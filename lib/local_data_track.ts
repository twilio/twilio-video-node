import { DataTrackSendError, liftTwilioError } from './errors.js';
import type { DataTrackSendResult, LocalDataTrack } from './types.js';

/** The result the native `send` resolves with. Code 0 means the SDK settled the send itself. */
type NativeSendResult = Omit<DataTrackSendResult, 'error'> & {
  error?: { code: number; message: string };
};

// Gives a native data track's failed sends an error class. Returns the same
// object: Rooms key data tracks by identity.
export function wrapDataTrackSend<T extends LocalDataTrack>(track: T): T {
  const nativeSend = track.send.bind(track) as unknown as (
    data: string | Buffer,
  ) => Promise<NativeSendResult>;
  // Not async: the native send throws RangeError and TypeError synchronously.
  track.send = data =>
    nativeSend(data).then(({ error, ...result }) => {
      if (!error) return result;
      return {
        ...result,
        error: error.code === 0 ? new DataTrackSendError(error.message) : liftTwilioError(error),
      };
    });
  return track;
}
