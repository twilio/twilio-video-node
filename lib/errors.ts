/**
 * Base class for all errors the SDK surfaces from Twilio. Carries a numeric
 * Twilio error `code` alongside the standard `Error` message. Subclasses pin a
 * specific code; an unmatched code is represented by a plain `TwilioError`, so
 * branch on `code` (see {@link ErrorCode}). Don't match on `message`: its text
 * can change in any release.
 *
 * Failures arrive as a synchronous throw, a rejection (from {@link connect},
 * {@link createLocalTracks} and {@link Room.getStats}), an event
 * (`disconnected`, `reconnecting`, `trackPublicationFailed`,
 * `trackSubscriptionFailed`), or the result of {@link LocalDataTrack.send}.
 *
 * Errors the SDK raises itself, such as a connect timeout, extend `Error`
 * instead and have no `code`. Identify them by class.
 *
 * Misuse, such as a bad argument or a call the current state doesn't allow,
 * throws a built-in `TypeError`, `RangeError` or `Error` with no `code`, as each
 * method's `@throws` lists. Any other `Error`, or a `TwilioError` with `code` 0,
 * is an SDK bug: please report it.
 */
export class TwilioError extends Error {
  /** The Twilio error code identifying the failure. See {@link ErrorCode} for known values. */
  readonly code: number;

  constructor(code: number, message?: string) {
    super(message || '');
    this.code = code;
    this.name = 'TwilioError';
  }
}

/**
 * Constructor shape shared by every generated {@link TwilioError} subclass:
 * constructible with an optional message override, and carrying the Twilio
 * numeric `code` as a static.
 */
export interface TwilioErrorClass {
  new (message?: string): TwilioError;
  /** The Twilio numeric error code every instance of this class carries. */
  readonly code: number;
}

/**
 * Build a `TwilioError` subclass pinned to one code, with a canonical message.
 *
 * Generated rather than hand-written: there are two dozen of these, they differ
 * only in name, code and message, and each hand-rolled copy is a place for the
 * code and the class to drift apart.
 *
 * Each error is declared as `export class X extends defineError(...) {}` rather
 * than `export const X = defineError(...)`. A `const` binds only a value, so
 * `function handle(e: RoomNotFoundError)` would not compile; a class declaration
 * binds the type name as well, which is what callers had before this was
 * generated.
 */
function defineError(name: string, code: number, defaultMessage: string): TwilioErrorClass {
  const cls = class extends TwilioError {
    static readonly code = code;
    constructor(message?: string) {
      super(code, message || defaultMessage);
      this.name = name;
    }
  };
  // Without this the class reports as the anonymous expression name in stacks
  // and in `cls.name`.
  Object.defineProperty(cls, 'name', { value: name });
  return cls;
}

// --- Access token (201xx) ---

/** The access token passed to {@link connect} is malformed or otherwise invalid. Code `20101`. */
export class AccessTokenInvalidError extends defineError(
  'AccessTokenInvalidError',
  20101,
  'Invalid Access Token',
) {}
/** The access token's header is invalid. Code `20102`. */
export class AccessTokenHeaderInvalidError extends defineError(
  'AccessTokenHeaderInvalidError',
  20102,
  'Invalid Access Token header',
) {}
/** The access token's issuer or subject is invalid. Code `20103`. */
export class AccessTokenIssuerInvalidError extends defineError(
  'AccessTokenIssuerInvalidError',
  20103,
  'Invalid Access Token issuer/subject',
) {}
/** The access token has expired. Code `20104`. */
export class AccessTokenExpiredError extends defineError(
  'AccessTokenExpiredError',
  20104,
  'Access Token expired or expiration date invalid',
) {}
/** The access token is not yet valid. Code `20105`. */
export class AccessTokenNotYetValidError extends defineError(
  'AccessTokenNotYetValidError',
  20105,
  'Access Token not yet valid',
) {}
/** The access token has no Video grant. Code `20106`. */
export class AccessTokenGrantsInvalidError extends defineError(
  'AccessTokenGrantsInvalidError',
  20106,
  'Invalid Access Token grants',
) {}
/** The access token signature is invalid. Code `20107`. */
export class AccessTokenSignatureInvalidError extends defineError(
  'AccessTokenSignatureInvalidError',
  20107,
  'Invalid Access Token signature',
) {}

// --- Signaling (530xx) ---

/** The client cannot establish or maintain the signaling connection. Code `53000`. */
export class SignalingConnectionError extends defineError(
  'SignalingConnectionError',
  53000,
  'Signaling connection error',
) {}
/** The signaling connection was disconnected. Code `53001`. */
export class SignalingConnectionDisconnectedError extends defineError(
  'SignalingConnectionDisconnectedError',
  53001,
  'Signaling connection disconnected',
) {}
/** The signaling connection timed out. Code `53002`. */
export class SignalingConnectionTimeoutError extends defineError(
  'SignalingConnectionTimeoutError',
  53002,
  'Signaling connection timed out',
) {}

// --- Room (531xx) ---

/** Connecting to the Room failed. Code `53104`. */
export class RoomConnectFailedError extends defineError(
  'RoomConnectFailedError',
  53104,
  'Unable to connect to Room',
) {}
/** The Room already holds its maximum number of participants. Code `53105`. */
export class RoomMaxParticipantsExceededError extends defineError(
  'RoomMaxParticipantsExceededError',
  53105,
  'Room contains too many Participants',
) {}
/** {@link connect} targeted a Room that does not exist and cannot be created. Code `53106`. */
export class RoomNotFoundError extends defineError('RoomNotFoundError', 53106, 'Room not found') {}
/** The Room has already completed. Code `53118`. */
export class RoomCompletedError extends defineError(
  'RoomCompletedError',
  53118,
  'Room completed',
) {}
/**
 * {@link connect} targeted a Room whose type this SDK doesn't support, such as a
 * Peer-to-Peer or Go Room. Use a Group Room. Code `53126`.
 */
export class RoomLegacyRoomTypeDeprecatedError extends defineError(
  'RoomLegacyRoomTypeDeprecatedError',
  53126,
  'Legacy room type no longer supported',
) {}

// --- Participant (532xx) ---

/** Publishing would exceed the Room's maximum simultaneously published tracks. Code `53203`. */
export class ParticipantMaxTracksExceededError extends defineError(
  'ParticipantMaxTracksExceededError',
  53203,
  'The maximum number of published tracks allowed in the Room at the same time has been reached',
) {}
/** Another participant is already connected with this identity. Code `53205`. */
export class ParticipantDuplicateIdentityError extends defineError(
  'ParticipantDuplicateIdentityError',
  53205,
  'Participant disconnected because of duplicate identity',
) {}

// --- Track (533xx) ---

/** The track is invalid. Code `53300`. */
export class TrackInvalidError extends defineError(
  'TrackInvalidError',
  53300,
  'Track is invalid',
) {}
/** The track name is invalid. Code `53301`. */
export class TrackNameInvalidError extends defineError(
  'TrackNameInvalidError',
  53301,
  'Track name is invalid',
) {}
/** The track name is too long. Code `53302`. */
export class TrackNameTooLongError extends defineError(
  'TrackNameTooLongError',
  53302,
  'Track name is too long',
) {}
/** The track name contains invalid characters. Code `53303`. */
export class TrackNameCharsInvalidError extends defineError(
  'TrackNameCharsInvalidError',
  53303,
  'Track name contains invalid characters',
) {}
/** A different track is already published under this name. Code `53304`. */
export class TrackNameIsDuplicatedError extends defineError(
  'TrackNameIsDuplicatedError',
  53304,
  'Track name is duplicated',
) {}
/** A data track message was not sent because the send buffer had no room for it. Code `53307`. */
export class TrackDataTrackSendBufferFullError extends defineError(
  'TrackDataTrackSendBufferFullError',
  53307,
  'Data Track send buffer is full',
) {}

// --- Media (534xx) ---

/** The client could not create a local media description. Code `53400`. */
export class MediaClientLocalDescFailedError extends defineError(
  'MediaClientLocalDescFailedError',
  53400,
  'Client is unable to create or apply a local media description',
) {}
/** The server could not create a local media description. Code `53401`. */
export class MediaServerLocalDescFailedError extends defineError(
  'MediaServerLocalDescFailedError',
  53401,
  'Server is unable to create or apply a local media description',
) {}
/** The client could not apply a remote media description. Code `53402`. */
export class MediaClientRemoteDescFailedError extends defineError(
  'MediaClientRemoteDescFailedError',
  53402,
  'Client is unable to apply a remote media description',
) {}
/** The server could not apply a remote media description. Code `53403`. */
export class MediaServerRemoteDescFailedError extends defineError(
  'MediaServerRemoteDescFailedError',
  53403,
  'Server is unable to apply a remote media description',
) {}
/**
 * No codec the peers both support could be negotiated. Surfaced through
 * `trackSubscriptionFailed` when a remote track cannot be decoded - notably an
 * H.264-only track before {@link enableH264} has been called. Also surfaced
 * through the local participant's `trackPublicationFailed` when a video track,
 * from `publishTrack` or passed to `connect()`, is published to a Room whose
 * video codecs exclude every codec this SDK can encode: VP8, plus H.264 once
 * enabled. Code `53404`.
 */
export class MediaNoSupportedCodecError extends defineError(
  'MediaNoSupportedCodecError',
  53404,
  'No supported codec',
) {}
/** The media connection failed or media activity ceased. Code `53405`. */
export class MediaConnectionError extends defineError(
  'MediaConnectionError',
  53405,
  'Media connection failed or Media activity ceased',
) {}
/** The data channel used by a data track had a problem. Code `53406`. */
export class MediaDataTrackFailedError extends defineError(
  'MediaDataTrackFailedError',
  53406,
  'The data channel used by the data track had a problem',
) {}

// --- SDK-local conditions ---
//
// These never reach Twilio, so no service code describes them. They extend
// `Error`, have no `code`, and are identified by class. Private numeric codes
// were avoided: a future Twilio code could collide with one, and adding codes
// later is additive while changing them is not.

/**
 * The native addon could not be loaded for this platform. Raised on import, so
 * the class can't be loaded to test with `instanceof`: check `error.name`.
 */
export class NativeBindingLoadError extends Error {
  constructor(message?: string, options?: { cause?: unknown }) {
    super(message || 'Failed to load the native addon');
    this.name = 'NativeBindingLoadError';
    if (options && 'cause' in options) {
      Object.defineProperty(this, 'cause', { value: options.cause, configurable: true });
    }
  }
}

/**
 * {@link enableH264} could not load the OpenH264 library: the file is missing
 * or can't be loaded, or it isn't OpenH264 2.7.x. The message carries the
 * dynamic loader's text, and `cause` the underlying error.
 */
export class H264LibraryLoadError extends Error {
  constructor(message?: string, options?: { cause?: unknown }) {
    super(message || 'Failed to load the OpenH264 library');
    this.name = 'H264LibraryLoadError';
    if (options && 'cause' in options) {
      Object.defineProperty(this, 'cause', { value: options.cause, configurable: true });
    }
  }
}

/**
 * No prebuilt addon exists for this OS and architecture, glibc is older than
 * 2.38, or the SDK was imported in a `worker_thread`. Raised on import, so the
 * class can't be loaded to test with `instanceof`: check `error.name`.
 */
export class UnsupportedPlatformError extends Error {
  constructor(message?: string) {
    super(message || 'Unsupported platform');
    this.name = 'UnsupportedPlatformError';
  }
}

/** {@link connect} did not settle within `connectionTimeout`. */
export class RoomConnectTimeoutError extends Error {
  constructor(message?: string) {
    super(message || 'Timed out connecting to the Room');
    this.name = 'RoomConnectTimeoutError';
  }
}

/** The media engine could not be created, so {@link connect} could not start. */
export class MediaEngineLoadError extends Error {
  constructor(message?: string) {
    super(message || 'Failed to create the media engine');
    this.name = 'MediaEngineLoadError';
  }
}

/**
 * The SDK settled a `LocalDataTrack.send()` itself because no Room could report it: the track was
 * not published, or its Room disconnected or was disposed, its publication failed, or the track was
 * destroyed before the send completed.
 */
export class DataTrackSendError extends Error {
  constructor(message?: string) {
    super(message || 'Failed to send data track message');
    this.name = 'DataTrackSendError';
  }
}

const SUBCLASSES_BY_CODE: Record<number, TwilioErrorClass> = {};
for (const cls of [
  AccessTokenInvalidError,
  AccessTokenHeaderInvalidError,
  AccessTokenIssuerInvalidError,
  AccessTokenExpiredError,
  AccessTokenNotYetValidError,
  AccessTokenGrantsInvalidError,
  AccessTokenSignatureInvalidError,
  SignalingConnectionError,
  SignalingConnectionDisconnectedError,
  SignalingConnectionTimeoutError,
  RoomConnectFailedError,
  RoomMaxParticipantsExceededError,
  RoomNotFoundError,
  RoomCompletedError,
  RoomLegacyRoomTypeDeprecatedError,
  ParticipantMaxTracksExceededError,
  ParticipantDuplicateIdentityError,
  TrackInvalidError,
  TrackNameInvalidError,
  TrackNameTooLongError,
  TrackNameCharsInvalidError,
  TrackNameIsDuplicatedError,
  TrackDataTrackSendBufferFullError,
  MediaClientLocalDescFailedError,
  MediaServerLocalDescFailedError,
  MediaClientRemoteDescFailedError,
  MediaServerRemoteDescFailedError,
  MediaNoSupportedCodecError,
  MediaConnectionError,
  MediaDataTrackFailedError,
]) {
  SUBCLASSES_BY_CODE[cls.code] = cls;
}

/**
 * Build a `TwilioError` (or matching subclass) from a numeric error code.
 * For a registered code the subclass's canonical message is used and any
 * supplied `message` is ignored. For an unregistered code the supplied
 * `message` is preserved.
 */
export function twilioErrorFromCode(code: number, message?: string): TwilioError {
  if (!Number.isInteger(code)) {
    return new TwilioError(0, message || 'Unknown error');
  }
  const Subclass = SUBCLASSES_BY_CODE[code];
  if (Subclass) {
    return new Subclass();
  }
  return new TwilioError(code, message);
}

/**
 * Normalize an SDK-emitted error payload into a `TwilioError`.
 *
 * @internal SDK-emitted payloads only. An unrecognized code keeps its `message`
 * verbatim, so never pass untrusted input.
 */
export function liftTwilioError(raw: unknown): TwilioError {
  if (raw instanceof TwilioError) return raw;
  if (raw && typeof raw === 'object' && typeof (raw as { code?: unknown }).code === 'number') {
    const { code, message } = raw as { code: number; message?: string };
    return twilioErrorFromCode(code, message);
  }
  if (typeof raw === 'string') return new TwilioError(0, raw);
  if (raw instanceof Error) return new TwilioError(0, raw.message);
  if (
    raw &&
    typeof raw === 'object' &&
    typeof (raw as { message?: unknown }).message === 'string'
  ) {
    return new TwilioError(0, (raw as { message: string }).message);
  }
  return new TwilioError(0, 'Unknown error');
}
