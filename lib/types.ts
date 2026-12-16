import type { DataTrackSendError, TwilioError } from './errors.js';

// SID/identity type aliases that document intent at call sites
// (e.g. `Map<Track.SID, ...>`). These are plain strings, not branded types.
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Track {
  /** A Track SID (`MT...`), unique per published track. */
  export type SID = string;
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Participant {
  /** A Participant SID (`PA...`), unique per participant in a room. */
  export type SID = string;
  /** A Participant's application-defined identity string. */
  export type Identity = string;
}

/** A single plane (Y, U, or V) of a decoded I420 video frame. `stride` is the byte width of each row, which may exceed `width`. */
export interface I420Plane {
  /** The plane's samples, `stride * height` bytes long. */
  data: Buffer;
  /** Bytes per row, at least `width` and possibly padded for alignment. */
  stride: number;
  /** Plane width in samples. Half the frame width for the U and V planes. */
  width: number;
  /** Plane height in samples. Half the frame height for the U and V planes. */
  height: number;
}

/**
 * An I420 video frame to push into a {@link LocalVideoTrack} via its `write`
 * method. Uses the same planar layout as the delivered {@link VideoFrame}, so a
 * received frame can be re-published without reshaping it.
 *
 * Each plane's `data` must be at least `stride * height` bytes (`ceil(height / 2)`
 * for the 2x-subsampled `u`/`v` planes). `width` and `height` must be positive,
 * even and at most 16383; other dimensions are rejected with a `RangeError`.
 *
 * Buffers are copied synchronously during `write()`, so the caller may reuse or
 * free them as soon as it returns.
 */
export interface VideoFrameInput {
  /** Always `'I420'`. Optional; rejected if present and not `'I420'`. */
  format?: 'I420';
  /** Frame width in pixels. Must be positive, even and at most 16383. */
  width: number;
  /** Frame height in pixels. Must be positive, even and at most 16383. */
  height: number;
  /** Luminance plane. */
  y: I420Plane;
  /** Blue-difference chrominance plane, half resolution in each dimension. */
  u: I420Plane;
  /** Red-difference chrominance plane, half resolution in each dimension. */
  v: I420Plane;
  /**
   * Presentation time in **microseconds**. Defaults to the current monotonic
   * time when omitted, which is correct for an application-paced live source.
   */
  timestamp?: number;
  /** Clockwise rotation to apply on display, in degrees. Defaults to `0`. */
  rotation?: 0 | 90 | 180 | 270;
}

/** A decoded I420 video frame delivered by {@link RemoteVideoTrack.frames}. `frameId` increments per frame. */
export interface VideoFrame {
  /** Always `'I420'`. The only pixel format this SDK delivers. */
  format: 'I420';
  /** Frame width in pixels. */
  width: number;
  /** Frame height in pixels. */
  height: number;
  /** Luminance plane. */
  y: I420Plane;
  /** Blue-difference chrominance plane, half resolution in each dimension. */
  u: I420Plane;
  /** Red-difference chrominance plane, half resolution in each dimension. */
  v: I420Plane;
  /**
   * Local time WebRTC scheduled the frame to render, in **microseconds** on a monotonic
   * clock. On macOS that clock differs from the one `AudioFrame.timestamp` uses.
   */
  timestamp: number;
  /** When the sender captured the frame, in microseconds, if the sender reported it. */
  captureTimestamp?: number;
  /** RTP timestamp from the packet that carried this frame, if available. */
  rtpTimestamp?: number;
  /** SDK-generated monotonic per-track counter, for gap and drop detection. */
  frameId: number;
  /** Clockwise rotation to apply on display, in degrees. */
  rotation?: 0 | 90 | 180 | 270;
  /**
   * Optional release hint. Not required for correctness - the
   * frame is an owned copy and GC reclaims it - but calling it lets GC reclaim
   * the plane buffers while the frame is still held. Idempotent; reading plane data after `close()`
   * throws.
   */
  close?(): void;
}

/** A PCM audio frame to push into a {@link LocalAudioTrack} via its `write` method. `pcm` is int16 mono samples at 48 kHz; `frames` is the sample count. */
export interface AudioFrameInput {
  /** Interleaved signed 16-bit little-endian samples, `frames * 2` bytes long. Copied synchronously by `write()`. */
  pcm: Buffer;
  /** Number of samples per channel in {@link AudioFrameInput.pcm}. */
  frames: number;
  /** Presentation time in **microseconds**. Defaults to "now" when omitted. */
  timestamp?: number;
}

/** A PCM audio frame delivered by {@link RemoteAudioTrack.frames}. Always `PCM_S16LE`; `frameId` increments per frame. */
export interface AudioFrame {
  /** Always `'PCM_S16LE'`. The only sample format this SDK delivers. */
  format: 'PCM_S16LE';
  /** Samples per second. */
  sampleRate: number;
  /** Number of interleaved channels in {@link AudioFrame.pcm}. */
  channels: number;
  /** Number of samples per channel in {@link AudioFrame.pcm}. */
  frames: number;
  /** Interleaved signed 16-bit little-endian samples. */
  pcm: Buffer;
  /** Local receive time, in **microseconds** on a monotonic clock. */
  timestamp: number;
  /** Not set on audio frames. */
  captureTimestamp?: number;
  /** Not set on audio frames. */
  rtpTimestamp?: number;
  /** SDK-generated monotonic per-track counter, for gap and drop detection. */
  frameId: number;
  /** Optional release hint. Idempotent; reading `pcm` after `close()` throws. */
  close?(): void;
}

/**
 * How a bounded frame queue behaves when it is full.
 *
 * Both modes buffer up to `maxQueue` frames and then apply `drop`; the mode
 * sets the default `maxQueue`.
 *
 * - `latest` defaults to 1, so only the most recent frame is kept. Right for
 *   live video, where a stale frame has no value.
 * - `queue` defaults to 10. Right for audio, where a small buffer smooths
 *   receiver jitter and gaps degrade transcription.
 */
export type BackpressureMode = 'latest' | 'queue';

/** Per-call delivery policy for {@link RemoteVideoTrack.frames} / {@link RemoteAudioTrack.frames}. */
export interface FrameDeliveryOptions {
  /** Defaults to `latest` for video, `queue` for audio. */
  mode?: BackpressureMode;
  /** Queue bound. Defaults to 1 for `latest`, 10 for `queue`. Capped at 1024. */
  maxQueue?: number;
  /** Which frame to shed when full: `oldest` (default) or `newest`, the arriving frame. */
  drop?: 'oldest' | 'newest';
}

/**
 * Receive-side statistics for one remote track. `framesDropped` sums frames
 * shed by the JS policy queue and frames shed at the native transfer boundary,
 * so it is the total the consumer never saw.
 */
export interface DeliveryStats {
  /** Frames handed to the consumer. */
  framesDelivered: number;
  /** Cumulative frames dropped by backpressure, across both queues. */
  framesDropped: number;
  /** Current combined queue occupancy. */
  queueDepth: number;
  /** The configured bound for the JS policy queue. */
  maxQueue: number;
  /** Timestamp of the most recently delivered frame, in microseconds. */
  lastTimestamp?: number;
}

/**
 * Publish-side statistics for one local track.
 *
 * Video publish is synchronous - `write()` hands the frame straight to the
 * encoder - so there is no SDK-side send queue and `sendQueueDepth`/`maxQueue`
 * are `0`; a `framesDropped` there means libwebrtc's adapter rejected the
 * frame. Audio publish does have a bounded queue, drained at 10 ms, so its
 * depth and bound are real.
 *
 * For audio, `framesWritten`, `framesDropped`, `lastTimestamp` and
 * `timestampRegressions` count this track's own `write()` calls, while
 * `sendQueueDepth` and `maxQueue` describe the audio device shared by every
 * local audio track in the process. With one local audio track - the normal
 * case - the distinction does not arise.
 */
export interface WriteStats {
  /**
   * Frames `write()` returned `true` for. A frame can still be lost after it is
   * accepted, so this doesn't count frames sent.
   */
  framesWritten: number;
  /**
   * Frames `write()` returned `false` for: for video, rejected by libwebrtc's
   * adapter; for audio, they were not queued (see {@link LocalAudioTrack.write}).
   */
  framesDropped: number;
  /** Current buffered frames. Always `0` for video. */
  sendQueueDepth: number;
  /** Queue bound. Always `0` for video. For audio, the bound in 10 ms chunks. */
  maxQueue: number;
  /** Timestamp of the most recently accepted frame, in microseconds. */
  lastTimestamp?: number;
  /**
   * Frames accepted whose `timestamp` did not advance past the previous one.
   *
   * Counted, not rejected: a producer may legitimately restart (looping a
   * file), and silently reordering or discarding would hide a real problem.
   * A rising count on a live source means the timestamps being supplied are
   * wrong, which will show up downstream as jitter.
   */
  timestampRegressions: number;
}

/** Raw-frame source configuration for a {@link LocalVideoTrack}. */
export interface RawVideoSourceOptions {
  /** Always `'raw'`. Reserved for future source kinds (encoded, file, stream). */
  type: 'raw';
  /** Always `'I420'`. */
  format: 'I420';
  /** Encoder width hint, in pixels. Must be positive, even and at most 16383. */
  width: number;
  /** Encoder height hint, in pixels. Must be positive, even and at most 16383. */
  height: number;
  /** Encoder frame-rate hint. */
  fps?: number;
}

/** Raw-frame source configuration for a {@link LocalAudioTrack}. */
export interface RawAudioSourceOptions {
  /** Always `'raw'`. */
  type: 'raw';
  /** Always `'PCM_S16LE'`. */
  format: 'PCM_S16LE';
  /** Always 48000. WebRTC audio is 48 kHz internally. */
  sampleRate: 48000;
  /** Always 1. */
  channels: 1;
  /**
   * Publish queue bound, in 10 ms chunks. Defaults to 50 (~500 ms).
   *
   * A {@link LocalAudioTrack.write} is accepted only if it fits whole within
   * this bound; otherwise nothing is buffered and `write()` returns `false`.
   * A single `write()` larger than the bound can never fit and is always
   * rejected, so size this to the largest burst you intend to publish.
   *
   * @remarks
   * The publish queue lives in the process-wide audio device shared by every
   * local audio track, so this setting is **not per-track**: the most recent
   * value passed to any `createLocalAudioTrack` applies to all of them.
   */
  maxQueue?: number;
}

/** Options for {@link createLocalVideoTrack}. */
export interface CreateLocalVideoTrackOptions {
  /** Track name, unique across the local participant's published tracks. Defaults to a generated name such as `video-0`. */
  name?: string;
  /** Raw-frame source configuration, including encoder sizing hints. */
  source?: RawVideoSourceOptions;
}

/** Options for {@link createLocalAudioTrack}. */
export interface CreateLocalAudioTrackOptions {
  /** Track name, unique across the local participant's published tracks. Defaults to a generated name such as `audio-0`. */
  name?: string;
  /** Raw-frame source configuration, including the publish queue bound. */
  source?: RawAudioSourceOptions;
}

/** Options for {@link createLocalTracks}. Each key accepts a boolean to toggle the kind, or a per-track options object. */
export interface CreateLocalTracksOptions {
  /** Whether to create an audio track, or the options to create it with. Defaults to `true`. */
  audio?: boolean | CreateLocalAudioTrackOptions;
  /** Whether to create a video track, or the options to create it with. Defaults to `true`. */
  video?: boolean | CreateLocalVideoTrackOptions;
}

// `TwilioError` itself is exported from `./errors.js` as a class. Internal
// modules that only need its shape import it from there as a type.

/** Native media-factory options for creating a video track. */
export interface VideoTrackOptions {
  /** Track name, unique across the local participant's published tracks. */
  name?: string;
}

/** Native media-factory options for creating an audio track. */
export interface AudioTrackOptions {
  /** Track name, unique across the local participant's published tracks. */
  name?: string;
}

/** Internal — auto-detected by the SDK, not user-facing. */
export interface PlatformInfo {
  sdkVersion: string;
  platformVersion: string;
  deviceArchitecture: string;
}

/** A custom ICE (STUN/TURN) server. `username`/`credential` are required for TURN. */
export interface IceServer {
  /** STUN or TURN server URLs, such as `turn:global.turn.twilio.com:3478`. */
  urls: string[];
  /** Username for a TURN server that requires authentication. */
  username?: string;
  /** Credential for a TURN server that requires authentication. */
  credential?: string;
}

/** ICE transport configuration for {@link ConnectOptions}. `transportPolicy: 'relay'` forces all traffic through TURN. */
export interface IceOptions {
  /**
   * Which candidates to gather. `'relay'` forces all media through TURN,
   * which is useful for testing restrictive networks. Defaults to `'all'`.
   */
  transportPolicy?: 'all' | 'relay';
  /** Servers to use for candidate gathering, replacing the Twilio defaults. */
  iceServers?: IceServer[];
}

/**
 * Maximum send bitrates, in bits per second, rounded up to a multiple of 1000. An omitted or
 * `undefined` field keeps its current limit, and `null` resets it to the default.
 */
export interface EncodingParameters {
  /** Ceiling on outgoing audio bitrate, in bits per second. */
  maxAudioBitrate?: number | null;
  /** Ceiling on outgoing video bitrate, in bits per second. */
  maxVideoBitrate?: number | null;
}

/** Audio codecs that may be negotiated, in preference order. */
export type AudioCodec = 'opus' | 'PCMU';
/**
 * Video codec that may be negotiated. `H264` requires {@link enableH264} to be
 * called first.
 */
export type VideoCodec = 'VP8' | 'H264';

/** Video encoding strategy. Currently only `auto` (server-driven) is supported. */
export type VideoEncodingMode = 'auto';

/** Bandwidth-profile layout hint describing how remote video is arranged on screen. */
export type BandwidthProfileMode = 'collaboration' | 'grid' | 'presentation';
/** How the SDK switches off remote video tracks under bandwidth pressure. */
export type TrackSwitchOffMode = 'detected' | 'predicted' | 'disabled';
/** Whether track switch-off is driven automatically or controlled manually by the app. */
export type ClientTrackSwitchOffControl = 'auto' | 'manual';
/** Whether render-dimension content preferences are derived automatically or set manually. */
export type VideoContentPreferencesMode = 'auto' | 'manual';

/** Video portion of a {@link BandwidthProfileOptions}, controlling subscription bandwidth and switch-off behavior. */
export interface VideoBandwidthProfileOptions {
  /** How available bandwidth is divided between subscribed video tracks. */
  mode?: BandwidthProfileMode;
  /**
   * Ceiling on the total incoming video bitrate, in bits per second, rounded up to a multiple of
   * 1000.
   */
  maxSubscriptionBitrate?: number;
  /** When the server may stop delivering a subscribed video track to save bandwidth. */
  trackSwitchOffMode?: TrackSwitchOffMode;
  /** Whether the SDK or the application decides which tracks are switched off. */
  clientTrackSwitchOffControl?: ClientTrackSwitchOffControl;
  /**
   * Whether the SDK or the application chooses render dimensions.
   * {@link RemoteVideoTrack.setContentPreferences} takes effect only under `'manual'`.
   */
  contentPreferencesMode?: VideoContentPreferencesMode;
}

/** Bandwidth-profile options passed to {@link connect} to manage subscriber-side bandwidth. */
export interface BandwidthProfileOptions {
  /** Bandwidth settings for subscribed video tracks. */
  video?: VideoBandwidthProfileOptions;
}

/**
 * Network-quality reporting verbosity. `0` disables, `1` enables minimal
 * reporting.
 */
export type NetworkQualityVerbosity = 0 | 1;

/** Per-side network-quality reporting verbosities, passed via {@link ConnectOptions.networkQuality}. */
export interface NetworkQualityConfiguration {
  /** Local participant verbosity. Only `1` is valid; to disable reporting, pass `networkQuality: false`. */
  local?: 1;
  /** Remote participant verbosity. `0` disables reporting for remote participants. */
  remote?: NetworkQualityVerbosity;
}

/** Options for {@link connect}. All fields are optional; omitted feature toggles fall back to Room/server defaults. */
export interface ConnectOptions {
  /** Room name to connect to. When omitted, the Room SID is used as its name. */
  name?: string;
  /** Local video tracks to publish on join. */
  videoTracks?: LocalVideoTrack[];
  /** Local audio tracks to publish on join. */
  audioTracks?: LocalAudioTrack[];
  /** Local data tracks to publish on join. */
  dataTracks?: LocalDataTrack[];
  /** Enable Twilio Insights telemetry for this Room. */
  enableInsights?: boolean;
  /**
   * Subscribe to remote participants' tracks automatically. Defaults to `true`. When `false`, the
   * participant is subscribed to no remote audio, video or data track, and this SDK has no method
   * to subscribe. To receive tracks, update the participant's subscribe rules with the
   * [Track Subscriptions REST API](https://www.twilio.com/docs/video/api/track-subscriptions).
   */
  enableAutomaticSubscription?: boolean;
  /** Enable dominant-speaker detection, which powers {@link Room.dominantSpeaker} and the `dominantSpeakerChanged` event. */
  enableDominantSpeaker?: boolean;
  /**
   * Enable network-quality reporting. Pass `true` for default verbosity
   * (`local=1`, `remote=0`) or an object to set verbosities individually.
   * Setting `false` (or omitting) disables reporting.
   */
  networkQuality?: boolean | NetworkQualityConfiguration;
  /** Preferred audio codecs in descending priority. */
  preferredAudioCodecs?: AudioCodec[];
  /**
   * Preferred video codecs in descending priority. Preferring `H264` without
   * calling {@link enableH264} first makes {@link connect} reject with `TypeError`.
   */
  preferredVideoCodecs?: VideoCodec[];
  /** How outgoing video encodings are selected. */
  videoEncodingMode?: VideoEncodingMode;
  /** Limits on incoming media, controlling how subscribed tracks share bandwidth. */
  bandwidthProfile?: BandwidthProfileOptions;
  /** Subscribe to live transcriptions, delivered via the Room's `transcription` event. */
  receiveTranscriptions?: boolean;
  /** Signaling region to connect through (e.g. `us1`, `gll` for lowest-latency). */
  region?: string;
  /** Overrides for ICE candidate gathering and transport policy. */
  iceOptions?: IceOptions;
  /** Initial send-bitrate limits; equivalent to calling {@link LocalParticipant.setEncodingParameters} after connect. */
  encodingParameters?: EncodingParameters;
  /**
   * Milliseconds to wait for the Room to connect before giving up. On expiry
   * the promise rejects with a `RoomConnectTimeoutError` and the partially
   * built Room is disposed. Defaults to 30000. Pass `0` to wait indefinitely.
   */
  connectionTimeout?: number;
}

/** The kind of media a track carries. */
export type TrackKind = 'video' | 'audio' | 'data';

/** A local video track that the application feeds with I420 frames. Create via {@link createLocalVideoTrack}. */
export interface LocalVideoTrack {
  /** Track name, unique across the local participant's published tracks. */
  readonly name: string;
  /** Always `'video'`. */
  readonly kind: 'video';
  /** Whether the track is enabled; setting `false` publishes black/silent media without unpublishing. */
  enabled: boolean;
  /**
   * Push an I420 frame into the track.
   *
   * Buffers are copied synchronously, so the caller may reuse or free them as
   * soon as this returns.
   *
   * Throws `TypeError`/`RangeError` on invalid input (bad plane shape,
   * non-finite integers, non-numeric timestamp, invalid rotation, plane buffer
   * smaller than `stride * height`). Throws `Error` if the track is not bound
   * to a source.
   *
   * Returns `true` when the frame was handed to the encoder. The encoder can
   * still drop it, so `true` doesn't mean the frame was sent.
   *
   * Returns `false` when the frame was dropped - most commonly because the
   * encoder sink has not attached yet (frames written before `connect()`
   * resolves), but also when libwebrtc's adapter rate-limits or rejects the
   * frame's resolution.
   * Every `false` is counted in {@link LocalVideoTrack.getWriteStats}.
   */
  write(frame: VideoFrameInput): boolean;
  /** Publish-side counters for this track. */
  getWriteStats(): WriteStats;
}

/** A local audio track that the application feeds with PCM samples. Create via {@link createLocalAudioTrack}. */
export interface LocalAudioTrack {
  /** Track name, unique across the local participant's published tracks. */
  readonly name: string;
  /** Always `'audio'`. */
  readonly kind: 'audio';
  /** Whether the track is enabled; setting `false` publishes silence without unpublishing. */
  enabled: boolean;
  /**
   * Push a PCM audio frame into the track.
   *
   * Format is fixed at **48 kHz mono S16LE** — `AudioFrameInput` exposes no
   * sampleRate/channels fields, and `pcm` is interpreted as int16 mono samples.
   *
   * Samples are copied synchronously, so the caller may reuse or free `pcm` as
   * soon as this returns.
   *
   * Throws `TypeError`/`RangeError` on invalid input (missing/non-Buffer `pcm`,
   * non-integer `frames`, `pcm` shorter than `frames`, non-numeric timestamp).
   * Throws `Error` if the track is not bound to a source.
   *
   * Returns `true` when the samples were queued, `false` when they were not,
   * for example because they didn't fit in the bounded publish queue. Treat any
   * `false` as "not sent", not as an error, and don't assume it means the queue
   * is full. Queued audio is discarded while no local audio track is being sent,
   * including the first few hundred milliseconds after the track is published,
   * so `true` doesn't mean the samples were sent.
   *
   * A rejected write buffers nothing, so a write is never partially published;
   * a single write larger than `source.maxQueue` can never fit. Every `false`
   * is counted in {@link LocalAudioTrack.getWriteStats}.
   *
   * `timestamp` is observability-only on this path: audio publish is FIFO, so
   * it feeds {@link WriteStats.lastTimestamp} and
   * {@link WriteStats.timestampRegressions} without changing what is sent.
   */
  write(frame: AudioFrameInput): boolean;
  /** Publish-side counters for this track. */
  getWriteStats(): WriteStats;
  /**
   * Drop any buffered, not-yet-sent audio samples. Use to discard stale audio before resuming.
   * This also drops samples written to other local audio tracks in the process.
   */
  clearBuffer(): void;
}

/**
 * Options for {@link createLocalDataTrack}. `maxPacketLifeTime` and
 * `maxRetransmits` are mutually exclusive; setting either makes delivery
 * unreliable. Defaults are reliable, ordered delivery.
 */
export interface LocalDataTrackOptions {
  /** Track name, unique across the local participant's published tracks. Defaults to a generated name such as `data-0`. */
  name?: string;
  /** Max time (ms) to attempt retransmitting a message before dropping it. Mutually exclusive with `maxRetransmits`. */
  maxPacketLifeTime?: number | null;
  /** Max number of retransmit attempts per message. Mutually exclusive with `maxPacketLifeTime`. */
  maxRetransmits?: number | null;
  /** Whether messages are delivered in order. Defaults to `true`. */
  ordered?: boolean;
}

/** A local data track for sending string or binary messages. Create via {@link createLocalDataTrack}. */
export interface LocalDataTrack {
  /** Track name, unique across the local participant's published tracks. */
  readonly name: string;
  /** Always `'data'`. */
  readonly kind: 'data';
  /**
   * The maximum period of time in milliseconds in which retransmissions will be
   * sent, as passed to {@link createLocalDataTrack}, or `null` when unset.
   */
  readonly maxPacketLifeTime: number | null;
  /**
   * The maximum number of times a message is retransmitted before being given
   * up on, as passed to {@link createLocalDataTrack}, or `null` when unset.
   */
  readonly maxRetransmits: number | null;
  /** Whether delivery is reliable (neither retransmit limit set). */
  readonly reliable: boolean;
  /** Whether messages are delivered in the order they were sent. */
  readonly ordered: boolean;
  /**
   * Send a message to all subscribed remote participants.
   *
   * The returned promise **always resolves** - never rejects - so a
   * fire-and-forget `send()` cannot produce an unhandled rejection. Await it
   * only when the outcome matters. It resolves with `ok: false` at once when
   * the track is not published to a Room, or its last Room has disconnected. A
   * send still pending when the track's last Room disconnects or is disposed,
   * or when its publication fails (`trackPublicationFailed`), resolves with
   * `ok: false` then.
   *
   * @throws {RangeError} Synchronously, if the message exceeds 64 KB
   *   (`kMaxMessageSize`). Oversize messages are never transmitted.
   * @throws {TypeError} Synchronously, if `data` is not a string or Buffer.
   */
  send(data: string | Buffer): Promise<DataTrackSendResult>;
}

/**
 * Outcome of a {@link LocalDataTrack.send}. `ok` is `false` when the message
 * could not be sent or queued - most often because the send buffer had no room
 * for it - or when the track is not published to a Room.
 */
export interface DataTrackSendResult {
  /** Whether the message was sent or queued for sending. */
  ok: boolean;
  /** Identifier for this send, unique within the track. */
  messageId: number;
  /**
   * Why the send failed. Present only when `ok` is `false`: a
   * {@link TrackDataTrackSendBufferFullError} when the send buffer had no room for the message, a
   * {@link MediaDataTrackFailedError} when the data channel failed, or a {@link DataTrackSendError}
   * when the track was in no Room, or its Room or publication went away, before the send completed.
   * Only the first two have a `code`; check `instanceof TwilioError` before reading it.
   */
  error?: TwilioError | DataTrackSendError;
}

/** Desired render dimensions for a remote video track, used to right-size the publisher's encoding. */
export interface VideoRenderDimensions {
  /** Desired width in pixels. Must be a positive integer. */
  width: number;
  /** Desired height in pixels. Must be a positive integer. */
  height: number;
}

/** Per-track content preferences for a {@link RemoteVideoTrack}, applied via `setContentPreferences`. */
export interface VideoContentPreferences {
  /** Dimensions the application intends to render this track at. */
  renderDimensions?: VideoRenderDimensions;
}

// NOTE: `RemoteMediaTrack`'s type parameter refers to this interface, so it must stay in the
// published declarations. `stripInternal` matches the internal tag's text anywhere in the doc
// comment, so don't add or quote it there.
/**
 * Raw native shape of a remote video track. The exported `RemoteVideoTrack`
 * class wraps this and owns the `frames()` iterator and its policy queue.
 */
export interface NativeRemoteVideoTrack {
  /** Track name, as set by the publishing participant. */
  readonly name: string;
  /** Always `'video'`. */
  readonly kind: 'video';
  /** The track's SID (`MT...`), assigned by the server when published. */
  readonly sid: Track.SID;
  /** Whether the publisher currently has this track enabled. */
  readonly enabled: boolean;
  /** Whether the SDK has switched this track off (no frames delivered) under bandwidth pressure. Tracks the `videoTrackSwitchedOff`/`videoTrackSwitchedOn` events. */
  readonly isSwitchedOff: boolean;
  /** @internal Attach the native sink. `maxQueueDepth` bounds the transfer queue. */
  _attachFrameSink(callback: (frame: VideoFrame) => void, maxQueueDepth?: number): void;
  /** @internal Detach the native sink so frames stop crossing the boundary. */
  _detachFrameSink(): void;
  /** @internal Transfer-queue counters, folded into {@link DeliveryStats}. */
  _sinkStats(): { nativeDropped: number; nativeQueueDepth: number };
  /**
   * Tell the server what dimensions this track will be rendered at, so it can
   * pick a matching encoding. Takes effect only when the Room was joined with
   * a bandwidth profile whose `contentPreferencesMode` is `'manual'`.
   *
   * @param preferences - The desired render dimensions.
   * @throws {Error} If the Room was joined without `bandwidthProfile.video`.
   */
  setContentPreferences(preferences: VideoContentPreferences): void;
}

// NOTE: `RemoteMediaTrack`'s type parameter refers to this interface, so it must stay in the
// published declarations. `stripInternal` matches the internal tag's text anywhere in the doc
// comment, so don't add or quote it there.
/**
 * Raw native shape of a remote audio track. The exported `RemoteAudioTrack`
 * class wraps this.
 */
export interface NativeRemoteAudioTrack {
  /** Track name, as set by the publishing participant. */
  readonly name: string;
  /** Always `'audio'`. */
  readonly kind: 'audio';
  /** The track's SID (`MT...`), assigned by the server when published. */
  readonly sid: Track.SID;
  /** Whether the publisher currently has this track enabled. */
  readonly enabled: boolean;
  /** @internal Attach the native sink. `maxQueueDepth` bounds the transfer queue. */
  _attachFrameSink(callback: (frame: AudioFrame) => void, maxQueueDepth?: number): void;
  /** @internal Detach the native sink so frames stop crossing the boundary. */
  _detachFrameSink(): void;
  /** @internal Transfer-queue counters, folded into {@link DeliveryStats}. */
  _sinkStats(): { nativeDropped: number; nativeQueueDepth: number };
}

/**
 * Raw native shape of a remote data track. The exported `RemoteDataTrack` class
 * wraps this and re-exposes messages as a `message` event.
 *
 * @internal
 */
export interface NativeRemoteDataTrack {
  /** Track name, as set by the publishing participant. */
  readonly name: string;
  /** Always `'data'`. */
  readonly kind: 'data';
  /** The track's SID (`MT...`), assigned by the server when published. */
  readonly sid: Track.SID;
  /**
   * The maximum period of time in milliseconds in which the publisher
   * retransmits messages, or `null` when they left it unset. A publisher's
   * `65535` also reads back as `null`, because the subscribed track reports it
   * the same way it reports an unset limit; use `reliable` to tell the two
   * apart.
   */
  readonly maxPacketLifeTime: number | null;
  /**
   * The maximum number of times the publisher retransmits a message before
   * giving up, or `null` when unset. `65535` reads back as `null`, as for
   * {@link NativeRemoteDataTrack.maxPacketLifeTime}.
   */
  readonly maxRetransmits: number | null;
  /** Whether delivery is reliable (the publisher set neither retransmit limit). */
  readonly reliable: boolean;
  /** Whether the publisher sends messages in order. */
  readonly ordered: boolean;
  /**
   * Register the message callback, replacing any previous one. `dropped` counts
   * messages the native queue discarded since the previous call.
   */
  onMessage(callback: (data: string | Buffer, dropped: number) => void): void;
  /** Remove the message callback so messages stop being delivered. Pair with `onMessage` to release the listener. */
  removeMessageCallback(): void;
}

/** Raw native shape of a track publication. The exported `TrackPublication` class wraps this. */
export interface TrackPublication {
  trackSid: Track.SID;
  trackName: string;
  kind: TrackKind;
  isTrackEnabled: boolean;
}

/** Raw native shape of a remote track publication, adding subscription state and the subscribed track. */
export interface RemoteTrackPublication extends TrackPublication {
  isSubscribed: boolean;
  track?: NativeRemoteVideoTrack | NativeRemoteAudioTrack | NativeRemoteDataTrack;
}

/** Width/height in pixels reported in track stats. */
export interface StatsVideoDimensions {
  /** Frame width in pixels. */
  width: number;
  /** Frame height in pixels. */
  height: number;
}

/** Stats common to every track. `timestamp` is in milliseconds since the Unix epoch; `trackSid` is the Track SID (`MT...`). */
export interface TrackStats {
  /** Name of the codec negotiated for this track, such as `opus` or `VP8`. */
  codec: string;
  /** Packets lost on this track over the connection's lifetime. */
  packetsLost: number;
  /** RTP synchronization source identifier for this track's stream. */
  ssrc: string;
  /** When this snapshot was taken, in milliseconds since the Unix epoch. */
  timestamp: number;
  /** SID of the track these stats describe. */
  trackSid: Track.SID;
}

/** Send-side stats for a local track. `roundTripTime` is in seconds. */
export interface LocalTrackStats extends TrackStats {
  /** Bytes sent for this track over the connection's lifetime. */
  bytesSent: number;
  /** Packets sent for this track over the connection's lifetime. */
  packetsSent: number;
  /** Most recent round-trip time to the server, in seconds. */
  roundTripTime: number;
}

/** Receive-side stats for a remote track. */
export interface RemoteTrackStats extends TrackStats {
  /** Bytes received for this track over the connection's lifetime. */
  bytesReceived: number;
  /** Packets received for this track over the connection's lifetime. */
  packetsReceived: number;
}

/** Send-side audio stats. `audioLevel` is the linear input level; `jitter` is in milliseconds. */
export interface LocalAudioTrackStats extends LocalTrackStats {
  /** Linear input level of the audio being sent. */
  audioLevel: number;
  /** Variation in packet arrival timing, in milliseconds. */
  jitter: number;
}

/** Send-side video stats. `captureDimensions`/`captureFrameRate` describe input, `dimensions`/`frameRate` describe what is encoded. */
export interface LocalVideoTrackStats extends LocalTrackStats {
  /** Dimensions of the frames written into the track, before encoding. */
  captureDimensions: StatsVideoDimensions;
  /** Dimensions of the frames actually encoded and sent. */
  dimensions: StatsVideoDimensions;
  /** Rate at which frames are written into the track, in frames per second. */
  captureFrameRate: number;
  /** Rate at which frames are encoded and sent, in frames per second. */
  frameRate: number;
  /** Frames encoded for this track over the connection's lifetime. */
  framesEncoded: number;
}

/** Receive-side audio stats. `audioLevel` is the linear output level; `jitter` is in milliseconds. */
export interface RemoteAudioTrackStats extends RemoteTrackStats {
  /** Linear output level of the audio being received. */
  audioLevel: number;
  /** Variation in packet arrival timing, in milliseconds. */
  jitter: number;
}

/** Receive-side video stats describing the decoded stream. */
export interface RemoteVideoTrackStats extends RemoteTrackStats {
  /** Dimensions of the decoded frames. */
  dimensions: StatsVideoDimensions;
  /** Rate at which frames are received and decoded, in frames per second. */
  frameRate: number;
}

/** A stats snapshot for one peer connection, returned by {@link Room.getStats}. */
export interface StatsReport {
  /** Identifier of the peer connection these stats came from. */
  peerConnectionId: string;
  /** Send-side stats, one entry per published audio track. */
  localAudioTrackStats: LocalAudioTrackStats[];
  /** Send-side stats, one entry per published video track. */
  localVideoTrackStats: LocalVideoTrackStats[];
  /** Receive-side stats, one entry per subscribed audio track. */
  remoteAudioTrackStats: RemoteAudioTrackStats[];
  /** Receive-side stats, one entry per subscribed video track. */
  remoteVideoTrackStats: RemoteVideoTrackStats[];
}

/** A {@link Room}'s connection state. */
export type RoomState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/** Native SDK log verbosity, from `off` (silent) to `all` (most verbose). Set via {@link setLogLevel}. */
export type LogLevel = 'off' | 'fatal' | 'error' | 'warning' | 'info' | 'debug' | 'trace' | 'all';

/** Options for {@link enableH264}. */
export interface EnableH264Options {
  /**
   * Path to an OpenH264 2.7.x shared library. A path without a `/` is read
   * relative to the working directory, never through the library search path.
   */
  openh264Path: string;
  /**
   * Must be `true`. Confirms that you have obtained all patent licenses that
   * using H.264 requires; the SDK does not provide them.
   */
  confirmPatentLicensingCompliance: true;
}

// Internal: the shape of the native C++ addon
/** @internal */
export interface NativeAddon {
  setLogLevel(level: LogLevel | number): void;
  /** Writes `message` through the native SDK's logger at info level. For tests. */
  logLine(message: string): void;
  connect(token: string, options: Record<string, unknown>): NativeRoom;
  MediaFactory: new () => NativeMediaFactory;
  /**
   * Loads the OpenH264 library at `path` and returns its version. Throws if it
   * can't be loaded or isn't the supported major.minor. Never unloaded.
   */
  loadOpenH264(path: string): { major: number; minor: number; revision: number };
  /**
   * The video formats the encoder and decoder factories of a MediaFactory
   * created now would report, before WebRTC adds its RTX, RED and FEC entries
   * to the SDP, or `null` when no OpenH264 library is loaded and rtc-cpp's
   * built-in factories apply.
   */
  videoCodecFormats(): { encoders: NativeVideoFormat[]; decoders: NativeVideoFormat[] } | null;
  /**
   * Runs one key frame with the given luma plane (`width * height` bytes,
   * neutral chroma) through the OpenH264 encoder and decoder a MediaFactory
   * would create, and returns the Annex B bitstream, the size the encoder
   * reported, and the decoded luma plane. For tests. Throws if no OpenH264
   * library is loaded or either codec fails.
   */
  encodeH264Frame(
    width: number,
    height: number,
    maxFramerate: number,
    luma: Buffer,
  ): {
    bitstream: Buffer;
    encodedWidth: number;
    encodedHeight: number;
    decoded: { width: number; height: number; luma: Buffer };
  };
}

/** @internal */
export interface NativeVideoFormat {
  name: string;
  parameters: Record<string, string>;
}

/** @internal */
export interface NativeMediaFactory {
  createVideoTrack(options: VideoTrackOptions): LocalVideoTrack;
  createAudioTrack(options: AudioTrackOptions): LocalAudioTrack;
  createDataTrack(options: LocalDataTrackOptions): LocalDataTrack;
}

/** @internal */
export interface NativeRoom {
  readonly name: string;
  readonly sid: string;
  readonly state: string;
  readonly mediaRegion: string;
  readonly isRecording: boolean;
  readonly localParticipant: NativeLocalParticipant;
  readonly dominantSpeaker: NativeRemoteParticipant | null;
  readonly remoteParticipants: NativeRemoteParticipant[];
  disconnect(): void;
  dispose(): void;
  setEventCallback(cb: (event: string, data?: unknown) => void): void;
  getStats(callback: (error: Error | null, reports: StatsReport[]) => void): void;
}

/** A participant's connection state within a {@link Room}. */
export type ParticipantState = 'connected' | 'reconnecting' | 'disconnected';

/** @internal */
export interface NativeLocalParticipant {
  readonly identity: string;
  readonly sid: string;
  readonly state: string;
  readonly networkQualityLevel: number | null;
  readonly signalingRegion: string;
  readonly videoTracks: TrackPublication[];
  readonly audioTracks: TrackPublication[];
  readonly dataTracks: TrackPublication[];
  publishTrack(track: LocalVideoTrack | LocalAudioTrack | LocalDataTrack): boolean;
  unpublishTrack(track: LocalVideoTrack | LocalAudioTrack | LocalDataTrack): boolean;
  setEncodingParameters(params?: EncodingParameters): void;
  setEventCallback(cb: (event: string, data?: unknown) => void): void;
}

/**
 * @internal The native data track's count of Rooms it is published in. The
 * engine reports a send's outcome only through a Room, so with none the track
 * settles sends itself.
 */
export interface NativeLocalDataTrack extends LocalDataTrack {
  _attachRoom(): void;
  _detachRoom(): void;
  /** Resolves every pending send with `ok: false` if the track is in no Room. */
  _settlePendingIfUnpublished(reason: string): void;
}

/** @internal */
export interface NativeRemoteParticipant {
  readonly identity: string;
  readonly sid: string;
  readonly state: string;
  readonly networkQualityLevel: number | null;
  readonly videoTracks: RemoteTrackPublication[];
  readonly audioTracks: RemoteTrackPublication[];
  readonly dataTracks: RemoteTrackPublication[];
  setEventCallback(cb: (event: string, data?: unknown) => void): void;
}
