import type {
  Room,
  ConnectOptions,
  RemoteTrack,
  RemoteTrackPublication,
  TwilioError,
} from '../../lib/index.js';
import { connect } from '../../lib/index.js';
import { generateToken } from './token.js';

const CONNECTION_TIMEOUT = 15_000;

// Recorded so a subscribe timeout can report its cause. Two different faults
// both look like zero trackSubscribed events: a listener attached after the
// subscription already completed, and a media connection that failed
// (MediaConnectionError, 53405). Publications reporting isSubscribed with no
// failure event mean the event was missed; a failure code with nothing
// subscribed means the media connection failed.
interface RoomDiag {
  identity: string;
  room: Room;
  connectedAt: number;
  log: string[];
}

const liveRooms = new Set<RoomDiag>();

function describeError(error: unknown): string {
  if (!error) return 'no error';
  const e = error as { name?: string; code?: number; message?: string };
  return `${e.name}(${e.code}): ${e.message}`;
}

function watchRoom(identity: string, room: Room): RoomDiag {
  const diag: RoomDiag = { identity, room, connectedAt: Date.now(), log: [] };
  const record = (line: string) => diag.log.push(`+${Date.now() - diag.connectedAt}ms ${line}`);
  room.on('disconnected', (_room, error) => record(`disconnected ${describeError(error)}`));
  room.on('reconnecting', error => record(`reconnecting ${describeError(error)}`));
  room.on('reconnected', () => record('reconnected'));
  room.on('connectFailure', error => record(`connectFailure ${describeError(error)}`));
  room.on('trackSubscriptionFailed', (error, publication, participant) =>
    record(
      `trackSubscriptionFailed ${participant.identity}/${publication.trackName} ${describeError(error)}`,
    ),
  );
  room.on('trackSubscribed', (track, _publication, participant) =>
    record(`trackSubscribed ${participant.identity}/${track.kind}/${track.name}`),
  );
  room.on('participantConnected', p => record(`participantConnected ${p.identity}`));
  room.on('participantDisconnected', p => record(`participantDisconnected ${p.identity}`));
  liveRooms.add(diag);
  return diag;
}

/**
 * Snapshot every Room not yet cleaned up: its recorded lifecycle and failure
 * events, and each remote publication's current `isSubscribed` state. Appended
 * to subscribe-timeout errors so a failure reports which mechanism produced it.
 */
function describeLiveRooms(): string {
  const now = Date.now();
  const lines = ['--- live rooms at timeout ---'];
  for (const { identity, room, connectedAt, log } of liveRooms) {
    lines.push(
      `[${identity}] ${room.sid} state=${room.state} connected=${new Date(connectedAt).toISOString()} age=${now - connectedAt}ms`,
    );
    for (const participant of room.participants.values()) {
      const pubs = [...participant.tracks.values()].map(
        p => `${p.kind}/${p.trackName} isSubscribed=${p.isSubscribed}`,
      );
      lines.push(
        `  remote ${participant.identity} state=${participant.state}: ${pubs.join(', ') || 'no publications'}`,
      );
    }
    lines.push(...log.map(line => `  ${line}`));
    if (log.length === 0) lines.push('  (no events recorded)');
  }
  return lines.join('\n');
}

type ConnectTrackOptions = Pick<
  ConnectOptions,
  | 'videoTracks'
  | 'audioTracks'
  | 'dataTracks'
  | 'enableDominantSpeaker'
  | 'networkQuality'
  | 'bandwidthProfile'
  | 'preferredVideoCodecs'
  | 'encodingParameters'
  | 'enableAutomaticSubscription'
>;

async function connectToRoom(
  identity: string,
  roomName: string,
  opts: ConnectTrackOptions = {},
): Promise<{ room: Room; cleanup: () => Promise<void> }> {
  const token = await generateToken(identity, roomName);

  const roomPromise = connect(token, {
    name: roomName,
    videoTracks: opts.videoTracks || [],
    audioTracks: opts.audioTracks || [],
    dataTracks: opts.dataTracks || [],
    ...('enableDominantSpeaker' in opts && { enableDominantSpeaker: opts.enableDominantSpeaker }),
    ...('networkQuality' in opts && { networkQuality: opts.networkQuality }),
    ...('bandwidthProfile' in opts && { bandwidthProfile: opts.bandwidthProfile }),
    ...('preferredVideoCodecs' in opts && { preferredVideoCodecs: opts.preferredVideoCodecs }),
    ...('encodingParameters' in opts && { encodingParameters: opts.encodingParameters }),
    ...('enableAutomaticSubscription' in opts && {
      enableAutomaticSubscription: opts.enableAutomaticSubscription,
    }),
  });

  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`Connection timeout for ${identity}`)), CONNECTION_TIMEOUT),
  );

  const room = await Promise.race([roomPromise, timeoutPromise]);
  const diag = watchRoom(identity, room);

  return {
    room,
    cleanup() {
      liveRooms.delete(diag);
      // `disconnected` has already fired and will not again, so waiting for it
      // would only sit out the fallback.
      if (room.state === 'disconnected') {
        room.dispose();
        return Promise.resolve();
      }
      return new Promise<void>(resolve => {
        const fallback = setTimeout(resolve, 3000);
        room.once('disconnected', () => {
          clearTimeout(fallback);
          resolve();
        });
        room.dispose();
      });
    },
  };
}

// The first `kind` track `room` subscribes to, and the first `kind` track it
// fails to subscribe to. Call it before the track is published: missed events
// aren't replayed.
function watchTrackKind(room: Room, kind: 'audio' | 'video') {
  const subscribed = new Promise<RemoteTrack>(resolve => {
    const onSubscribed = (track: RemoteTrack) => {
      if (track.kind !== kind) return;
      room.removeListener('trackSubscribed', onSubscribed);
      resolve(track);
    };
    room.on('trackSubscribed', onSubscribed);
  });
  const failed = new Promise<[TwilioError, RemoteTrackPublication]>(resolve => {
    const onFailed = (error: TwilioError, publication: RemoteTrackPublication) => {
      if (publication.kind !== kind) return;
      room.removeListener('trackSubscriptionFailed', onFailed);
      resolve([error, publication]);
    };
    room.on('trackSubscriptionFailed', onFailed);
  });
  return { subscribed, failed };
}

export { connectToRoom, describeLiveRooms, watchTrackKind };
