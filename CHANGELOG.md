This SDK is currently in beta. It supports Linux x86-64, and macOS 26+ on arm64 for local
development only. See the [README](README.md#requirements) for details.

# 1.0.0-rc.6 (December 16, 2026)

## Bug Fixes

- `RemoteVideoTrack.frames({ mode: 'queue' })` without `maxQueue` now queues up to 10 frames, as
  documented, instead of 1. At 720p this can use about 26 MB per stream: up to 10 frames in native
  memory and 10 in JavaScript. Pass `maxQueue` to set a smaller bound.
- A `frames()` loop now ends on unsubscribe even when a `trackUnsubscribed` listener throws and the
  application handles `uncaughtException`. Before, the loop kept waiting until the Room
  disconnected.

## Documentation

- The `enableAutomaticSubscription` reference now says that with `false` no remote track is
  subscribed until you update the participant's subscribe rules with the Track Subscriptions REST
  API. It used to say tracks must be subscribed to explicitly, but the SDK has no method for that.
- Corrected docs that didn't match the SDK. `close()` on a received frame is optional and only
  lets garbage collection reclaim its buffers sooner. `frameDropped` counts only JS policy queue
  drops; `getStats().framesDropped` is the total. `VideoFrame.timestamp` is the scheduled render
  time, and on macOS uses a different clock from `AudioFrame.timestamp`. `AudioFrame.captureTimestamp` and
  `rtpTimestamp` are never set.

# 1.0.0-rc.5 (December 4, 2026)

## Breaking Changes

- A track name already in use now throws `TrackNameIsDuplicatedError`
  (`ErrorCode.TRACK_NAME_IS_DUPLICATED`, 53304) instead of `Error` from `publishTrack()` and
  `publishTracks()`. For tracks passed to `connect()`, `connect()` now rejects with it; before,
  `connect()` resolved and reading `room.localParticipant` threw.
- `connect()` rejects with `TypeError` instead of `Error` when `videoEncodingMode: 'auto'` is
  combined with a non-empty `preferredVideoCodecs` or a positive
  `encodingParameters.maxVideoBitrate`, and with the new `MediaEngineLoadError` instead of `Error`
  when the media engine can't be created.
- `createLocalDataTrack()` throws `TypeError` instead of `Error` when both `maxRetransmits` and
  `maxPacketLifeTime` are set.
- `LocalDataTrack.send()` now resolves a failed send with `error` set to an `Error` instead of a
  string: `TrackDataTrackSendBufferFullError` (`ErrorCode.TRACK_DATA_TRACK_SEND_BUFFER_FULL`,
  code 53307) when the send buffer is full, `MediaDataTrackFailedError`
  (`ErrorCode.MEDIA_DATA_TRACK_FAILED`, code 53406) when the data channel fails, or
  `DataTrackSendError` when the track isn't published, or its Room or publication goes away before
  the send completes. `error.message` keeps the previous text, so read `result.error.message`
  where you used `result.error`.
- `LocalParticipant.setEncodingParameters()` now keeps the limit of a field that is omitted or
  `undefined`, including one set by `connect()`, as documented. Before, it reset that limit to the
  default, and a call with no argument reset both. To reset a limit, pass `null`.
- `EncodingParameters.maxAudioBitrate` and `maxVideoBitrate` are now typed `number | null`.
- `NativeBindingLoadError`, `H264LibraryLoadError`, `UnsupportedPlatformError` and
  `RoomConnectTimeoutError` now extend `Error` instead of `TwilioError` and have no `code`, like the
  new `MediaEngineLoadError` and `DataTrackSendError`. `SDK_LOCAL_CODE` is removed. Identify these
  errors with `instanceof`.
- `maxAudioBitrate` and `maxVideoBitrate` (in `connect()` and
  `LocalParticipant.setEncodingParameters()`) and `bandwidthProfile.video.maxSubscriptionBitrate`
  are now read in bits per second, as documented, and rounded up to a multiple of 1000. Before,
  they were read as kilobits per second, so a limit such as `500_000` had no effect. If you passed
  kilobits per second, your limit is now 1000 times lower: multiply it by 1000.

## Features

- `connect()` now rejects with `RoomLegacyRoomTypeDeprecatedError`
  (`ErrorCode.ROOM_LEGACY_ROOM_TYPE_DEPRECATED`, code 53126) when Twilio refuses the Room's type,
  such as a Peer-to-Peer or Go Room. Use a Group Room.
- `maxAudioBitrate` and `maxVideoBitrate` accept `null` to reset the limit to the default, and
  `undefined` to leave it unchanged, in `setEncodingParameters()` and in `connect()`'s
  `encodingParameters`.

## Bug Fixes

- Updated the bundled Twilio Video SDK for C++ to 8.0.0, which includes a WebRTC security fix.
- `Room.isRecording` no longer flips back, and `recordingStarted` or `recordingStopped` no longer
  fires twice, when a late signaling update carries an older recording state.
- `LocalParticipant.setEncodingParameters()` with `maxVideoBitrate` on a Room connected with
  `videoEncodingMode: 'auto'` now throws `TypeError` instead of terminating the process.
- `LocalParticipant.setEncodingParameters()` now checks `maxAudioBitrate` and `maxVideoBitrate`
  the same way `connect()` does. A negative, fractional or non-finite bitrate, or one above
  `Number.MAX_SAFE_INTEGER`, throws `RangeError`. A value of another type throws `TypeError` with
  the same message as `connect()`. Before, such a value could be read as a different number; for
  example, `2 ** 32` was read as 0.
- Native log output now redacts access tokens and TURN credentials.
- The native addon is now linked with full RELRO on Linux and chained fixups on macOS, so its
  symbol bindings are read-only once it loads.
- A `RemoteDataTrack` now queues at most 1024 incoming messages while the JavaScript event loop is
  busy, instead of buffering without limit. When it is full the oldest message is dropped, and the
  process emits a warning with the number dropped.
- An `await` on an SDK promise, or inside an SDK event listener, now continues before the SDK
  delivers its next event. On Node.js 26.4.0 and later it could wait until a timer or another
  Node.js callback ran.
- `Room.getStats()` now rejects when the Room disconnects or is disposed while the call is pending.
  Before, a call made after `disconnect()`, or still pending at `dispose()`, never settled.

## Documentation

- The `TwilioError` reference describes how the SDK reports failures: where each error arrives, how
  to tell Twilio errors from SDK-local ones, and which misuse throws `TypeError`, `RangeError` or
  `Error`.
- `FRAME_CONTRACT.md` no longer says that nothing is discarded silently. It now lists the media
  that can be lost after `write()` returns `true`, such as audio written in the first few hundred
  milliseconds after a track is published, and how to detect it with `Room.getStats()`.

## Known Issues

- If the Room rejects the codec of the video tracks passed to `connect()` and no audio track was
  passed, for example VP8 in a Room that allows only H.264, the participant can't get a media
  connection. The SDK disconnects from the Room, and `disconnected` reports a
  `MediaClientRemoteDescFailedError` (53402). To avoid it, also pass an audio track to `connect()`,
  or publish the video with `publishTrack()` after `connect()` resolves. Joining again with the
  same tracks fails the same way.
- All local audio tracks in a process share one publish queue. Every enabled audio track being
  sent, in every Room, sends the samples written to any local audio track, including a disabled
  one, and `clearBuffer()` on any track drops all queued samples. Use one local audio track per
  process. To send the same audio to several Rooms, publish that track in each. To send different
  audio, use a separate process for each Room.

# 1.0.0-rc.4 (November 18, 2026)

## Breaking Changes

### The macOS prebuild is arm64

The package now ships linux-x64 and darwin-arm64 prebuilds, and no longer ships darwin-x64. On
Apple Silicon, use a native arm64 Node. On an Intel Mac or on Linux arm64, `npm install`
succeeds but importing the SDK throws `UnsupportedPlatformError`.

### Linux requires glibc 2.38 or later

The Linux addon now needs glibc 2.38 or later, libstdc++ `CXXABI_1.3.13` and `GLIBCXX_3.4.30`:
Ubuntu 24.04+ or Debian 13+. Ubuntu 22.04 and Debian 12 are no longer supported; importing the
SDK on them throws `UnsupportedPlatformError`.

### `getVersion()` returns the package version

`getVersion()` now returns this package's version, such as `1.0.0-rc.4`. It used to return the
version of the native video engine.

## Features

### H.264

`enableH264()` loads an OpenH264-compatible 2.7.x shared library that you provide, so Rooms can
send and receive H.264. `VideoCodec` now includes `'H264'`, and `isH264Enabled()`,
`EnableH264Options` and `H264LibraryLoadError` are new. You're responsible for obtaining all
applicable patent licenses for your use of H.264.

## Bug Fixes

- `LocalVideoTrack.write()` and `createLocalVideoTrack()` now throw a `RangeError` when a frame's or
  source's width or height is above 16383 pixels, the largest size the video encoder supports.
  Before, a large enough frame crashed the process.
- `LocalDataTrack.send()` now always settles. On a track in no Room, including after a disconnect,
  it resolves at once with `ok: false`; before, it never settled and kept the process alive, or
  reported success after a disconnect or `unpublishTrack()`. A pending send resolves with
  `ok: false` when the track's publication fails (`trackPublicationFailed`), or when the Room
  disconnects or `room.dispose()` is called, unless the track is still published in another Room.
- The process can now exit on its own after `room.dispose()`. Local tracks, remote participants
  and data tracks, and a `connect()` that failed immediately each left work registered with
  Node's event loop that was only released on garbage collection, if at all, so the process
  stayed alive until it called `process.exit()`.
- The published `.d.ts` files no longer reference declarations that were missing from the
  package. Compiling against them with `skipLibCheck: false` failed with TS2552 on
  `RemoteVideoTrack` and `RemoteAudioTrack`.
- Calling `room.dispose()` from a `participantDisconnected` listener no longer crashes the
  process.
- Importing the SDK in a `worker_thread` now throws `UnsupportedPlatformError`, including in apps
  that load it only in a worker. Loading it on both the main thread and a worker used to crash the
  process. Load it on the main thread only; frames can still be transferred to a worker for
  processing. Test runners that run files in worker threads, such as AVA by default or vitest with
  `pool: 'threads'`, hit this too; run them in child processes instead.
- A track passed to `connect()` that the Room rejects, such as VP8 video in an H.264-only Group
  Room, now emits `trackPublicationFailed` on `room.localParticipant` just after `connect()`
  resolves, and its name is free to reuse. Previously the failure was never reported, and
  publishing a new track with that name threw.
- Ending a remote track's `frames()` iterator after the Room ended remotely no longer risks
  crashing the process if a frame arrives at the same moment.

## Documentation

### `THIRD_PARTY_NOTICES` ships in the package

It lists the licenses of the third-party libraries in the prebuilt native addons.

## License

- The SDK source is now licensed under the Apache License 2.0. Earlier releases, through
  1.0.0-beta.2, were distributed under the Twilio Terms of Service. `LICENSE.md` also adds a
  disclaimer and indemnification clause for third-party codecs you load, such as OpenH264.

# 1.0.0-beta.2 (September 29, 2026)

## Documentation

- The README is now a short landing page. Usage guides are in the
  [developer docs](https://www.twilio.com/docs/video/node), and every exported symbol is in the
  [API reference](https://twilio.github.io/twilio-video-node/latest/).
- Example setup and the computer-vision model downloads moved to `examples/README.md`.
- The API reference renders `FRAME_CONTRACT.md`, `LIFECYCLE.md`, `SECURITY-PRIVACY.md`,
  `CHANGELOG.md`, `CONTRIBUTING.md`, `LICENSE.md` and `examples/README.md` as pages, so links
  between them stay relative to the version being read.
- `FRAME_CONTRACT.md` no longer says non-monotonic timestamps are accepted on both publish paths.
  On video, libwebrtc's adapter can reject such a frame: `write()` returns `false` and the frame
  is counted in `framesDropped`, not `timestampRegressions`.

# 1.0.0-beta.1 (September 25, 2026)

## Breaking Changes

### `frameId` is no longer accepted on published frames

`VideoFrameInput.frameId` and `AudioFrameInput.frameId` are removed. They were
typed and documented as "carried for tracing", but the publish path never read
them, so the value was silently discarded. `frameId` on _received_ frames is
unaffected: it is SDK-generated and monotonic per track.

```js
// Before - frameId was accepted and dropped
track.write({ ...frame, frameId: n });

// After - carry your own correlation outside the frame
track.write(frame);
```

### `FrameStream` is no longer exported

It is the internal queue behind `frames()`. `frames()` returns an
`AsyncIterableIterator`, which is the whole contract; exporting the class made
its internal constructor part of the public API. `MAX_QUEUE_CEILING` is still
exported.

### `UnsupportedPlatformError` is now thrown

Importing the SDK on a platform the addon is not built for, with no local build
present, throws `UnsupportedPlatformError` naming the platform, instead of a
`NativeBindingLoadError` advising a build that cannot succeed. A local build in
`build/Release` or `build/Debug` is loaded first, so contributors who compiled
the addon themselves on an unlisted platform are not blocked; an installed
package never has one, because `files` excludes `build/`.

`TwilioErrorClass`, the constructor shape shared by every error subclass, is now
exported as a type, and every exported error class exposes the static `code`
that shape requires - `NativeBindingLoadError` included.

### `frames()` replaces `onFrame()`

`RemoteVideoTrack.onFrame()` and `removeFrameCallback()` are removed. Receive
frames by async iteration instead. Awaiting each frame is what applies
backpressure; a callback could not.

```js
// Before
track.onFrame(frame => process(frame));
track.removeFrameCallback();

// After
for await (const frame of track.frames()) {
  await process(frame);
  frame.close?.();
}
// The loop ends on unsubscribe or Room disconnect. `break` releases the track.
```

Each track supports a single receiver. Fan out inside your own loop if several
consumers need the same stream.

### `RemoteDataTrack` messages are an event

```js
// Before
track.onMessage(data => handle(data));
track.removeMessageCallback();

// After
track.on('message', (data, track) => handle(data, track));
```

Any `EventEmitter` registration method works: `on`, `once`, `addListener`,
`prependListener`, `prependOnceListener`.

### Timestamps are microseconds as `number`, not nanoseconds as `bigint`

`timestampNs` and `captureTimestampNs` become `timestamp` and
`captureTimestamp`, in microseconds. Microsecond resolution stays exact in a JS
number for roughly 285 years, and the engine reports microseconds natively, so
this removes a conversion in both directions and lets frame timing be done with
ordinary arithmetic.

```js
// Before
const ms = Number(frame.timestampNs / 1_000_000n);
track.write({ ..., timestampNs: process.hrtime.bigint() });

// After
const ms = frame.timestamp / 1000;
track.write({ ... }); // omit `timestamp` and the SDK stamps "now"
```

### `VideoFrameInput` is planar

Input now uses the same shape as the delivered `VideoFrame`, so a received frame
can be republished without reshaping.

```js
// Before
track.write({
  y,
  u,
  v, // Buffers
  yStride,
  uStride,
  vStride,
  width,
  height,
});

// After
track.write({
  format: 'I420', // optional
  width,
  height,
  y: { data: y, stride: yStride, width, height },
  u: { data: u, stride: uStride, width: width / 2, height: height / 2 },
  v: { data: v, stride: vStride, width: width / 2, height: height / 2 },
});
```

### `LocalDataTrack.send()` returns a promise, and enforces the 64 KB limit

`send()` previously returned `void` and silently discarded a message larger than
`kMaxMessageSize`. It now throws a `RangeError` for an oversize message, and
returns a promise describing the outcome. The promise **always resolves**, so a
fire-and-forget `send()` cannot produce an unhandled rejection. A send still in
flight when the track is destroyed resolves with `ok: false` rather than being
left pending.

```js
const result = await track.send('hello');
if (!result.ok) console.warn('send failed:', result.error);
```

### Audio publish is bounded, and rejects rather than sheds

`LocalAudioTrack.write()` previously buffered up to **45 seconds** of audio and
always returned `true`. The queue is now bounded (~500 ms by default,
configurable through `source.maxQueue` in 10 ms chunks) and a write is accepted
only if it fits whole in the remaining space. When it does not fit, nothing is
buffered and `write()` returns `false`. A producer running at real-time cadence
is unaffected; one running faster now learns it is outrunning the wire instead
of silently accumulating latency.

A single `write()` larger than `maxQueue` can never fit and is always rejected,
so size `maxQueue` to the largest burst you intend to publish. A caller that
handed `write()` a whole utterance at once previously had the front of it
discarded silently; it now gets `false` and can resize the queue or split the
write.

### `source.mode` and `source.drop` are removed from audio track options

`RawAudioSourceOptions` no longer accepts `mode` or `drop`. Both were validated
and then discarded: the publish queue lives in the process-wide audio device,
which has one policy and cannot express a per-track one. `source.maxQueue` is
kept and now documents that it binds that shared device, so the most recent
value passed to `createLocalAudioTrack` applies to every local audio track in
the process. `mode`, `maxQueue` and `drop` on the receive side (`frames()`) are
unchanged and remain per-track.

### `AudioFrameInput.timestamp` is observability-only

Audio publish is FIFO: the audio device emits queued samples on its own 10 ms
cadence. The `timestamp` on a published audio frame feeds
`WriteStats.lastTimestamp` and `WriteStats.timestampRegressions` and does not
change what is sent or when. Video publish still carries the timestamp through
to the encoded frame. This documents existing behavior; nothing changed in the
publish path.

### The package ships linux-x64 and darwin-x64 prebuilds

The darwin-x64 prebuild requires macOS 26 or later and an x64 Node, so on Apple Silicon Node
must run under Rosetta. npm cannot check the macOS version, so on an older macOS the install
succeeds and loading the addon fails.

### `trackSubscribed` and `trackUnsubscribed` pass a `RemoteTrackPublication`

Listeners receive `(track, publication)` on a `RemoteParticipant` and
`(track, publication, participant)` on a `Room`, matching twilio-video.js. Update any listener
that took `(track, participant)` on a Room. On `trackUnsubscribed` the publication reports
`isSubscribed: false` and its `track` is `undefined`, as documented for
`RemoteTrackPublication`; the unsubscribed track is the event's first argument.

### Remote track events carry a `RemoteTrackPublication`

These four events passed a plain `{ trackSid, trackName }` record (plus `isSubscribed` on the
state events). They now pass the same `RemoteTrackPublication` the track collections return,
matching twilio-video.js and the `trackSubscribed` events. `trackSubscriptionFailed` carries one
too, in place of its own `{ trackSid, trackName, kind }` record. `RemoteTrackPublishEvent`,
`RemoteTrackStateEvent` and `RemoteTrackSubscriptionFailedEvent` are no longer exported.

```js
// Before - a record, with no way to reach the track
participant.on('trackPublished', pub => console.log(pub.trackSid));

// After - a publication, with kind, enabled state and the track once subscribed
participant.on('trackPublished', pub => {
  console.log(pub.trackSid, pub.kind, pub.isTrackEnabled, pub.isSubscribed);
  if (pub.kind === 'video' && pub.track) pub.track.frames();
});
```

### An event listener that throws is no longer ignored

The error is reported as an `uncaughtException`, and events queued behind it are retained, so
an application that handles `uncaughtException` still receives them. Previously such an error
produced no output at all, which was indistinguishable from an event that was never emitted. An
application relying on that behavior will start seeing `uncaughtException`.

### `disconnected` passes the Room first

Listeners receive `(room, error?)` instead of `(error?)`, matching twilio-video.js.

```js
// Before
room.on('disconnected', error => { ... });

// After
room.on('disconnected', (room, error) => { ... });
```

### `trackPublicationFailed` passes the track that failed

Listeners receive `(error, localTrack?)` instead of `(error)`. `localTrack` is the instance
passed to `publishTrack()`, or `undefined` when the failure cannot be attributed to a track
this participant still holds.

```js
// Before
localParticipant.on('trackPublicationFailed', error => { ... });

// After
localParticipant.on('trackPublicationFailed', (error, localTrack) => { ... });
```

## Features

- `RemoteVideoTrack.getStats()` / `RemoteAudioTrack.getStats()` return
  `DeliveryStats`: frames delivered, frames dropped, queue depth and the
  configured bound. Drops are counted in both the JS policy queue and the native
  transfer queue, so the number is the total the consumer never saw.
- `LocalVideoTrack.getWriteStats()` / `LocalAudioTrack.getWriteStats()` return
  `WriteStats` for the publish direction.
- A coalesced `frameDropped(count, sinceLastUs)` event on remote media tracks.
- `frames(options)` takes `mode` (`'latest'` | `'queue'`), `maxQueue` and `drop`
  (`'oldest'` | `'newest'`). Defaults are media-aware: video keeps only the
  newest frame, audio buffers a little to smooth jitter. `maxQueue` is capped so
  a misconfiguration cannot exhaust memory.
- The published type declarations no longer carry the SDK's `@internal`
  members. `_native`, `_attachFrameSink`, `_end` and the rest were annotated
  `@internal` but still landed in `index.d.ts`, so they appeared in consumer
  autocomplete as though they were API. None was documented or supported.
- `VideoFrame.close()` / `AudioFrame.close()` release the buffers promptly.
  Optional - the frame is an owned copy and GC reclaims it. Idempotent; reading
  plane data after `close()` throws.
- `CreateLocalVideoTrackOptions.source` pins the frame size, so a mismatched
  frame is rejected rather than silently rescaled.
  `CreateLocalAudioTrackOptions.source` bounds the publish queue.
- `ConnectOptions.connectionTimeout` (default 30s) rejects with
  `RoomConnectTimeoutError`. There was previously no timeout at any layer, so a
  wedged connect hung the caller indefinitely.
- One error subclass per known Twilio code, 26 in all, plus typed SDK-local
  errors (`NativeBindingLoadError`, `UnsupportedPlatformError`,
  `RoomConnectTimeoutError`, `DataTrackSendError`). Previously only 5 of the 26
  codes had a class.

## Bug Fixes

- `VideoFrame.frameId` now advances. It was taken from libwebrtc's
  `VideoFrame::id()`, which is not populated on the receive path and read `0`
  for every frame, so gap and drop detection was impossible despite being the
  documented purpose of the field. It is now an SDK-generated monotonic
  per-track counter, matching what the audio path already did.
- Frames dropped at the native-to-JS boundary are counted instead of discarded
  silently. The transfer queue always had a fixed depth of 5 with a drop-oldest
  policy; nothing reported it.
- `trackSubscribed` is now emitted for tracks a remote participant was already publishing when
  they joined. The observer the media engine calls is installed as soon as the participant
  connects, rather than one thread hop later, which is after the subscription has already
  completed. Rejoining participants were the most affected: the first join often reported its
  tracks and later ones silently did not.
- `trackUnsubscribed` is now emitted for every track a participant was still publishing when they
  disconnected. It could previously be lost because it and `participantDisconnected` were
  delivered on independent internal queues with no guaranteed order between them.
- Fixed several cases where a `RemoteParticipant` stopped receiving further track events after
  the SDK built a second internal wrapper for it, which happened on reading `room.participants`
  or `room.dominantSpeaker`, on a reconnect, or for a participant who was already in the Room
  when the local participant connected. Reading `room.participants` even once after a
  participant connected could permanently stop delivery of `trackSubscribed`,
  `trackUnsubscribed`, and related events for that participant, with no error.
- Fixed the equivalent issue for `RemoteDataTrack`: reading a participant's `dataTracks` (or
  `tracks`) a second time could stop message delivery to a `RemoteDataTrack` object obtained
  from an earlier read. Every independently obtained `RemoteDataTrack` for the same underlying
  track now receives messages, matching how multiple `RemoteVideoTrack`/`RemoteAudioTrack`
  objects for the same track already each receive frames.
- A participant is no longer kept in memory for the rest of the Room's lifetime after they
  disconnect. Their cached wrapper was previously released only as a side effect of a later
  `room.participants` read; an application that only listens to events, without reading that
  getter, retained every departed participant until the Room itself was disposed.
- `participantDisconnected` now arrives after that participant's final `trackUnsubscribed`
  events, and is emitted from the Room's own event queue so it stays in order with Room events
  raised before it, such as `dominantSpeakerChanged`. It is not ordered against a Room event
  raised in the same moment: a Room that ends as a participant leaves can report `disconnected`
  first, and an application that calls `room.dispose()` from that handler may not receive the
  `participantDisconnected` at all.
- `participantDisconnected` now reports the same `RemoteParticipant` object the application
  already received from `participantConnected` or `room.participants`. A `room.participants`
  read while the participant was leaving dropped the cached instance, so the event carried a
  second one: a listener attached to the original never saw the disconnect, and that original
  was never disposed.
- Fixed a crash during teardown when an event listener disposes the Room it is handling an
  event for. The internal event queue continued to touch its own state after the listener
  returned, which the `dispose()` had already freed.
- A `RemoteDataTrack` no longer delivers a message after `trackUnsubscribed` has been emitted
  for it. A message that was already on its way to the JS thread when the track was
  unsubscribed is now dropped, matching the documented contract.
- Two Rooms in the same process subscribed to the same published data track now each receive
  messages. They were keyed by Track SID, which is shared between them, so only the first Room
  received messages and tearing that Room down stopped delivery for the other one.
- Data track observers are no longer retained for the process's lifetime. They were released
  only when a track was explicitly unsubscribed, so any other teardown, such as disposing a
  Room mid-call, left them behind.

## Documentation

### API reference on GitHub Pages

The API reference for each release is published at https://twilio.github.io/twilio-video-node/,
which opens the latest version.

### `SECURITY-PRIVACY.md` ships in the package

It describes what the SDK does with decoded media and which obligations remain with the
application.

# 1.0.0-preview.3 (September 2, 2026)

## Documentation

- Added an API reference generated with TypeDoc, covering every exported symbol. Build it
  locally with `npm run docs`.

## Breaking Changes

- `VideoCodec` only accepts `'VP8'`, the only video codec this SDK supports in Group Rooms.
  `'H264'` and `'VP9'` are removed from the type and now throw
  `TypeError: Unknown video codec: <name>` from `connect()` instead of being silently accepted.

- `AudioCodec` only accepts `'opus'` and `'PCMU'`, the only audio codecs this SDK supports in
  Group Rooms. `'PCMA'` and `'G722'` are removed from the type and now throw
  `TypeError: Unknown audio codec: <name>` from `connect()`.

- `LocalDataTrack.maxPacketLifeTime` and `maxRetransmits` are now `number | null`, reporting
  `null` when unset instead of `65535`. Check for `null`, or use `reliable`. Both now report the
  value passed to `createLocalDataTrack()`, so a limit of `65535` reads back as `65535`.

- `ErrorCode.TRACK_NAME_TOO_LONG` is renamed to `ErrorCode.TRACK_NAME_INVALID`. The code it maps
  to, `53301`, is Twilio's `TrackNameInvalid`. `ErrorCode.TRACK_NAME_TOO_LONG` now maps to
  `53302`, the code that condition actually reports.

- `createLocalDataTrack()` validates delivery options. `maxPacketLifeTime` and `maxRetransmits`
  must be integers in `[0, 65535]` (`RangeError`, replacing the plain `Error` for negatives);
  `ordered` must be a boolean (`TypeError`). Invalid values were previously coerced.

## Features

- `RemoteDataTrack` exposes `maxPacketLifeTime` and `maxRetransmits`, so a subscriber can tell
  how the publisher configured delivery. A publisher's limit of `65535` reads back as `null`,
  since a subscribed track reports it the same way it reports an unset limit.

- `LocalDataTrackOptions.maxPacketLifeTime` and `maxRetransmits` accept `null`, so a value read
  off a track can be passed back into `createLocalDataTrack()`.

- `trackSubscriptionFailed` passes a `RemoteTrackSubscriptionFailedEvent` (`trackSid`,
  `trackName`, `kind`) after the error, so a listener can tell which publication failed.
  Existing single-argument listeners are unaffected.

## Bug Fixes

- Fixed a crash (`SIGSEGV`) during teardown of a Room that ended remotely. A remote track's
  frame sink was freed while still registered with the underlying WebRTC track, so the next
  frame delivered on an SDK-internal thread wrote through freed memory. Affected consumers
  using `RemoteAudioTrack.onFrame` or `RemoteVideoTrack.onFrame`.

- Data track options set to `undefined` are treated as unset. `{ maxRetransmits: undefined }`
  previously failed with `A number was expected`.

- Joining a Room that already had participants in it no longer misses their track
  events. `trackSubscribed`, `trackEnabled`, `trackDisabled`, `trackPublished`, and
  `trackUnpublished` were never emitted for participants who were already present.
  Participants who joined later were unaffected.

- Room now re-emits `trackSubscriptionFailed`. It was the only `RemoteParticipant` track
  event the Room did not forward, so `room` listeners never saw subscription failures.

# 1.0.0-preview.2 (July 23, 2026)

## Breaking Changes

- Room no longer emits a `connected` event. The underlying native signal was always
  one-shot and consumed internally to resolve `connect()`'s promise before the Room
  was returned, so a `room.on('connected', ...)` listener could never fire. TypeScript
  consumers with such a listener will see a compile error and should remove it;
  plain JavaScript consumers are unaffected.
