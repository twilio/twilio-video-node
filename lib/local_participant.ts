import type {
  NativeLocalParticipant,
  NativeLocalDataTrack,
  EncodingParameters,
  LocalVideoTrack,
  LocalAudioTrack,
  LocalDataTrack,
  ParticipantState,
  TrackPublication as RawTrackPublication,
  Participant,
  Track,
} from './types.js';
import {
  TwilioError,
  MediaNoSupportedCodecError,
  TrackNameIsDuplicatedError,
  liftTwilioError,
} from './errors.js';
import { TypedEventEmitter } from './typed_emitter.js';
import {
  LocalVideoTrackPublication,
  LocalAudioTrackPublication,
  LocalDataTrackPublication,
  type LocalTrackPublication,
  type LocalTrack,
} from './track_publication.js';

/** @internal The error for a second, different track under a name already in use. */
export function trackNameIsDuplicated(name: string): TrackNameIsDuplicatedError {
  return new TrackNameIsDuplicatedError(
    `A different track named "${name}" is already published. Track names must be unique.`,
  );
}

/**
 * @internal A Room's data tracks, each mapped to whether it is still published
 * there. Owned by the Room, since its LocalParticipant is created lazily.
 * `released` is set on disconnect or dispose, after which none is counted.
 */
export type RoomDataTracks = {
  published: Map<NativeLocalDataTrack, boolean>;
  released: boolean;
};

/** @internal Counts `track` as published in the Room that owns `dataTracks`, unless released. */
export function markPublished(dataTracks: RoomDataTracks, track: LocalTrack): void {
  const dataTrack = track as NativeLocalDataTrack;
  if (track.kind !== 'data' || dataTracks.released || dataTracks.published.get(dataTrack)) return;
  dataTracks.published.set(dataTrack, true);
  dataTrack._attachRoom();
}

function markUnpublished(dataTracks: RoomDataTracks, track: LocalTrack): void {
  const dataTrack = track as NativeLocalDataTrack;
  if (!dataTracks.published.get(dataTrack)) return;
  dataTracks.published.set(dataTrack, false);
  dataTrack._detachRoom();
}

/** Listener signatures for every event a {@link LocalParticipant} can emit. */
export type LocalParticipantEvents = {
  /**
   * A local track finished publishing and remote participants can now subscribe
   * to it.
   *
   * @param publication - The resulting publication, including the track's
   * server-assigned SID.
   */
  trackPublished: (publication: LocalTrackPublication) => void;
  /**
   * Publishing a local track failed. The track is not published, and remote
   * participants never see it.
   *
   * Also emitted, just after `connect()` resolves, for a track passed to
   * {@link connect} that the Room rejected. Attach the listener right after
   * `await connect()`, before awaiting anything else, to receive it; it is not
   * replayed. The track's name is then free to reuse.
   *
   * @param error - Why publishing failed.
   * @param localTrack - The track that failed to publish, or `undefined` if the
   * failure could not be attributed to a track this participant still holds.
   * Resolved by name, since a failed publication has no SID. If the name was
   * re-published while the failure was in flight, this is the newer track.
   */
  trackPublicationFailed: (error: TwilioError, localTrack?: LocalTrack) => void;
  /**
   * The local participant's network quality changed. Emitted only when the Room
   * was joined with network quality enabled for the local participant.
   *
   * @param level - Quality from 0 (worst) to 5 (best).
   */
  networkQualityLevelChanged: (level: number) => void;
};

/**
 * The local client's participant in a {@link Room}, reachable via
 * {@link Room.localParticipant}. Use it to publish and unpublish local tracks.
 * Track names must be unique across this participant's published tracks.
 */
export class LocalParticipant extends TypedEventEmitter<LocalParticipantEvents> {
  /** @internal */
  readonly _native: NativeLocalParticipant;
  private _publishedTracks = new Map<string, LocalTrack>();
  private _dataTracks: RoomDataTracks;
  private _unpublishFn = (track: LocalTrack): boolean => this.unpublishTrack(track);
  // Without audio, the first video track passed to connect() is the first media
  // section of the join. If the Room rejects its codec, rtc-cpp can't apply the
  // Room's answer and reports no error, so the Room disconnects with one.
  // TODO(VBLOCKS-7766, lrivas): remove once rtc-cpp can apply that answer.
  private _firstVideoWithoutAudio: LocalTrack | null = null;
  private _onNoMediaConnection: () => void;
  // The limits last accepted by the native layer, which replaces both on every call.
  private _encodingParameters: { maxAudioBitrate: number; maxVideoBitrate: number };

  /** @internal */
  constructor(
    nativeParticipant: NativeLocalParticipant,
    seededTracks: ReadonlyArray<LocalTrack> = [],
    dataTracks: RoomDataTracks = { published: new Map(), released: false },
    onNoMediaConnection: () => void = () => {},
    encodingParameters?: EncodingParameters,
  ) {
    super();
    this._native = nativeParticipant;
    this._dataTracks = dataTracks;
    this._onNoMediaConnection = onNoMediaConnection;
    this._encodingParameters = {
      maxAudioBitrate: encodingParameters?.maxAudioBitrate ?? 0,
      maxVideoBitrate: encodingParameters?.maxVideoBitrate ?? 0,
    };
    // Seed before setEventCallback wires up so a synchronously-delivered
    // native event resolves against a fully-populated publication map.
    for (const track of seededTracks) {
      this._publishedTracks.set(track.name, track);
    }
    if (!seededTracks.some(track => track.kind === 'audio')) {
      this._firstVideoWithoutAudio = seededTracks.find(track => track.kind === 'video') ?? null;
    }

    this._native.setEventCallback((event: string, data?: unknown) => {
      if (event === 'trackPublicationFailed') {
        // The native publish only failed asynchronously; drop the entry inserted
        // by publishTrack so the name is free to re-publish. Keyed by name
        // because a failed publication has no SID, with the ambiguity noted on
        // the event.
        const trackName = (data as { trackName?: string } | undefined)?.trackName;
        // Read the track out before dropping it, so the listener still receives
        // the instance that failed.
        const failedTrack = trackName ? this._publishedTracks.get(trackName) : undefined;
        if (trackName) this._publishedTracks.delete(trackName);
        const error = liftTwilioError(data);
        const firstVideo =
          failedTrack !== undefined && failedTrack === this._firstVideoWithoutAudio;
        if (firstVideo) this._firstVideoWithoutAudio = null;
        const noMediaConnection = firstVideo && error instanceof MediaNoSupportedCodecError;
        // A track that never got published has no Room to report its sends.
        if (failedTrack?.kind === 'data') {
          markUnpublished(this._dataTracks, failedTrack);
          (failedTrack as NativeLocalDataTrack)._settlePendingIfUnpublished(
            'Data track publication failed before the send completed',
          );
        }
        // Before emitting, so a throwing listener can't skip it. The native
        // `disconnected` event still arrives after this one.
        if (noMediaConnection) this._onNoMediaConnection();
        this.emit(event, error, failedTrack);
      } else if (event === 'trackPublished') {
        const raw = data as RawTrackPublication | undefined;
        if (raw?.trackName === this._firstVideoWithoutAudio?.name)
          this._firstVideoWithoutAudio = null;
        const pub = this._resolvePublishedTrack(raw);
        if (pub) this.emit(event, pub);
      } else {
        this.emit(event, data);
      }
    });
  }

  /** This participant's identity, taken from the `identity` grant in the access token. */
  get identity(): Participant.Identity {
    return this._native.identity;
  }

  /** This participant's SID (`PA...`), assigned by Twilio on connect. */
  get sid(): Participant.SID {
    return this._native.sid;
  }

  /** Current connection state of the local participant within the Room. */
  get state(): ParticipantState {
    return this._native.state as ParticipantState;
  }

  /**
   * Network quality score from `0` (worst) to `5` (best), or `null` when
   * network-quality reporting was not enabled at {@link connect}. Updated by
   * the `networkQualityLevelChanged` event.
   */
  get networkQualityLevel(): number | null {
    return this._native.networkQualityLevel;
  }

  /** The geographic region (e.g. `us1`) of the signaling server this participant is connected to. */
  get signalingRegion(): string {
    return this._native.signalingRegion;
  }

  /** Published video tracks, keyed by Track SID (`MT...`). A fresh map is built on each access. */
  get videoTracks(): Map<Track.SID, LocalVideoTrackPublication> {
    const map = new Map<Track.SID, LocalVideoTrackPublication>();
    for (const raw of this._native.videoTracks) {
      const track = this._publishedTracks.get(raw.trackName) as LocalVideoTrack | undefined;
      map.set(raw.trackSid, new LocalVideoTrackPublication(raw, track ?? null, this._unpublishFn));
    }
    return map;
  }

  /** Published audio tracks, keyed by Track SID (`MT...`). A fresh map is built on each access. */
  get audioTracks(): Map<Track.SID, LocalAudioTrackPublication> {
    const map = new Map<Track.SID, LocalAudioTrackPublication>();
    for (const raw of this._native.audioTracks) {
      const track = this._publishedTracks.get(raw.trackName) as LocalAudioTrack | undefined;
      map.set(raw.trackSid, new LocalAudioTrackPublication(raw, track ?? null, this._unpublishFn));
    }
    return map;
  }

  /** Published data tracks, keyed by Track SID (`MT...`). A fresh map is built on each access. */
  get dataTracks(): Map<Track.SID, LocalDataTrackPublication> {
    const map = new Map<Track.SID, LocalDataTrackPublication>();
    for (const raw of this._native.dataTracks) {
      const track = this._publishedTracks.get(raw.trackName) as LocalDataTrack | undefined;
      map.set(raw.trackSid, new LocalDataTrackPublication(raw, track ?? null, this._unpublishFn));
    }
    return map;
  }

  /** All published tracks (video, audio, and data) merged into one map, keyed by Track SID (`MT...`). */
  get tracks(): Map<Track.SID, LocalTrackPublication> {
    const map = new Map<Track.SID, LocalTrackPublication>();
    for (const [sid, pub] of this.videoTracks) map.set(sid, pub);
    for (const [sid, pub] of this.audioTracks) map.set(sid, pub);
    for (const [sid, pub] of this.dataTracks) map.set(sid, pub);
    return map;
  }

  /**
   * Publish a local track to the Room. Returns synchronously; the actual
   * publication is confirmed later by the `trackPublished` event or, on
   * failure, `trackPublicationFailed`.
   *
   * @returns `true` if the native publish was accepted, `false` otherwise.
   * @throws {TrackNameIsDuplicatedError} If a different track instance is already published under
   *   the same name.
   */
  publishTrack(track: LocalVideoTrack | LocalAudioTrack | LocalDataTrack): boolean {
    this._assertUniqueName(track as LocalTrack);
    const result = this._native.publishTrack(track);
    if (result) {
      this._publishedTracks.set(track.name, track as LocalTrack);
      markPublished(this._dataTracks, track as LocalTrack);
    }
    return result;
  }

  /**
   * Stop publishing a local track. The track object itself is not stopped and
   * may be re-published.
   *
   * @returns `true` if the track was published and is now unpublished, `false` otherwise.
   */
  unpublishTrack(track: LocalVideoTrack | LocalAudioTrack | LocalDataTrack): boolean {
    const result = this._native.unpublishTrack(track);
    if (result) {
      this._publishedTracks.delete(track.name);
      markUnpublished(this._dataTracks, track as LocalTrack);
    }
    return result;
  }

  /**
   * Guards the name-keying of `_publishedTracks`.
   * @throws {TrackNameIsDuplicatedError} If a different track instance is already published under
   *   `track.name`.
   */
  private _assertUniqueName(track: LocalTrack): void {
    const existing = this._publishedTracks.get(track.name);
    if (existing && existing !== track) {
      throw trackNameIsDuplicated(track.name);
    }
  }

  /**
   * Builds the publication for `trackPublished`, resolving the track instance by
   * name when known and falling back to the payload so a publish is never dropped.
   */
  private _resolvePublishedTrack(
    raw: RawTrackPublication | undefined,
  ): LocalTrackPublication | undefined {
    if (!raw?.trackSid) return undefined;
    const track = this._publishedTracks.get(raw.trackName);
    switch (raw.kind) {
      case 'video':
        return new LocalVideoTrackPublication(
          raw,
          (track as LocalVideoTrack) ?? null,
          this._unpublishFn,
        );
      case 'audio':
        return new LocalAudioTrackPublication(
          raw,
          (track as LocalAudioTrack) ?? null,
          this._unpublishFn,
        );
      case 'data':
        return new LocalDataTrackPublication(
          raw,
          (track as LocalDataTrack) ?? null,
          this._unpublishFn,
        );
      default:
        throw new Error(`Unexpected track kind: ${raw.kind}`);
    }
  }

  /**
   * Publish several tracks in order, returning one result per track. Stops and
   * rethrows if any track's name collides (see {@link LocalParticipant.publishTrack}),
   * so tracks before the failing one may already be published.
   *
   * @returns The per-track results, index-aligned with `tracks`.
   * @throws {TrackNameIsDuplicatedError} If a different track instance is already published under
   *   the same name.
   */
  publishTracks(tracks: (LocalVideoTrack | LocalAudioTrack | LocalDataTrack)[]): boolean[] {
    return tracks.map(t => this.publishTrack(t));
  }

  /**
   * Unpublish several tracks, returning one result per track.
   *
   * @returns The per-track results, index-aligned with `tracks`.
   */
  unpublishTracks(tracks: (LocalVideoTrack | LocalAudioTrack | LocalDataTrack)[]): boolean[] {
    return tracks.map(t => this.unpublishTrack(t));
  }

  /**
   * Set the maximum send bitrates for published audio and video. Applies to all
   * current and future published tracks. A field that is omitted or `undefined`
   * keeps its current limit, including one set by {@link connect}, and `null`
   * resets it to the default.
   *
   * @throws {TypeError} If `maxVideoBitrate` is above 0 and the Room was connected with
   *   `videoEncodingMode: 'auto'`.
   * @throws {TypeError} If `maxAudioBitrate` or `maxVideoBitrate` is not a number, `null` or
   *   `undefined`.
   * @throws {RangeError} If `maxAudioBitrate` or `maxVideoBitrate` is negative, fractional, not
   *   finite, or above `Number.MAX_SAFE_INTEGER`.
   */
  setEncodingParameters(params?: EncodingParameters): void {
    const next = { ...this._encodingParameters };
    for (const field of ['maxAudioBitrate', 'maxVideoBitrate'] as const) {
      const value = params?.[field];
      if (value === null) next[field] = 0;
      else if (value !== undefined) next[field] = value;
    }
    this._native.setEncodingParameters(next);
    this._encodingParameters = next;
  }

  /** Release this participant's cached publications and event listeners. Called by {@link Room.dispose}. */
  dispose(): void {
    this._publishedTracks.clear();
    this.removeAllListeners();
  }
}
