import { describe, it, expect, beforeAll, afterAll, onTestFinished } from 'vitest';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectToRoom, describeLiveRooms } from './helpers/connect.js';
import { generateToken, badTokens } from './helpers/token.js';
import { createGroupRoom } from './helpers/rooms.js';
import { generateI420Frame, generateAudioSamples } from './helpers/media.js';
import type {
  RemoteVideoTrack,
  RemoteAudioTrack,
  RemoteDataTrack,
  RemoteParticipant,
  VideoFrame,
  AudioFrame,
  RemoteTrack,
  LocalTrack,
  LocalTrackPublication,
  LocalParticipant,
  RemoteTrackPublication,
  StatsReport,
  VideoContentPreferences,
} from '../lib/index.js';
import {
  connect,
  createLocalVideoTrack,
  createLocalAudioTrack,
  createLocalDataTrack,
  isH264Enabled,
  LocalVideoTrackPublication,
  RemoteVideoTrackPublication,
  TwilioError,
  MediaNoSupportedCodecError,
  MediaClientRemoteDescFailedError,
} from '../lib/index.js';
import type { EventEmitter } from 'node:events';

const TIMEOUT = {
  subscribe: 15_000,
  mediaFlow: 10_000,
  // SDP renegotiation after publishTrack + trackSubscribed needs time to complete
  // before the encoder sink attaches and frames actually flow
  negotiate: 3_000,
} as const;

function uniqueRoom(): string {
  return `test-${crypto.randomUUID()}`;
}

/**
 * Resolve once `count` of a participant's publications report `isSubscribed`.
 * Polls state rather than counting events, because a subscription completing
 * before a listener attaches is never replayed. Tests that join a Room whose
 * participants are already publishing use this: those subscriptions can
 * complete before connect() resolves, when no trackSubscribed listener can
 * exist yet. It is the pattern the README documents for applications.
 */
async function waitForSubscribed(
  participant: RemoteParticipant,
  count: number,
  timeout: number,
): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const subscribed = [...participant.tracks.values()].filter(p => p.isSubscribed).length;
    if (subscribed >= count) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${count} subscribed tracks; got ${subscribed}\n${describeLiveRooms()}`,
      );
    }
    await sleep(250);
  }
}

function waitForEvents<T = unknown>(
  emitter: EventEmitter,
  event: string,
  count: number,
  timeout: number,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const received: T[] = [];
    const attachedAt = new Date().toISOString();
    const timer = setTimeout(() => {
      emitter.removeListener(event, handler);
      reject(
        new Error(
          (count === 1
            ? `Timeout waiting for '${event}'`
            : `Timeout waiting for ${count} '${event}' events; got ${received.length}`) +
            ` (listener attached ${attachedAt})\n${describeLiveRooms()}`,
        ),
      );
    }, timeout);
    const handler = (arg: T) => {
      received.push(arg);
      if (received.length < count) return;
      clearTimeout(timer);
      emitter.removeListener(event, handler);
      resolve(received);
    };
    emitter.on(event, handler);
  });
}

function waitForEvent<T = unknown>(
  emitter: EventEmitter,
  event: string,
  timeout: number,
): Promise<T> {
  return waitForEvents<T>(emitter, event, 1, timeout).then(([first]) => first);
}

/**
 * Resolve with the next participant to join `room`, and a promise of its first
 * `count` `event` events. The listener is attached inside the
 * participantConnected handler, the only point guaranteed to precede them: a
 * listener attached after awaiting the join can miss a subscription that
 * completed in the meantime.
 */
function waitForJoin<T = unknown>(
  room: EventEmitter,
  event: string,
  count: number,
  timeout: number,
): Promise<{ participant: RemoteParticipant; events: Promise<T[]> }> {
  const joined = new Promise<{ participant: RemoteParticipant; events: Promise<T[]> }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        room.removeListener('participantConnected', onJoin);
        reject(new Error(`Timeout waiting for 'participantConnected'\n${describeLiveRooms()}`));
      }, timeout);
      const onJoin = (participant: RemoteParticipant) => {
        clearTimeout(timer);
        room.removeListener('participantConnected', onJoin);
        const events = waitForEvents<T>(participant, event, count, timeout);
        // A test that fails before awaiting `events` would otherwise report its
        // later timeout as an unhandled rejection against whichever test runs next.
        events.catch(() => {});
        resolve({ participant, events });
      };
      room.on('participantConnected', onJoin);
    },
  );
  // A test that fails before awaiting the join would otherwise report this
  // timeout as an unhandled rejection against whichever test runs next.
  joined.catch(() => {});
  return joined;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function connectPair(roomName: string, opts = {}) {
  const connA = await connectToRoom('alice', roomName, opts);

  const aSeesBPromise = waitForEvent<RemoteParticipant>(
    connA.room,
    'participantConnected',
    TIMEOUT.subscribe,
  );
  const connB = await connectToRoom('bob', roomName, opts);

  let remoteA: RemoteParticipant | undefined = [...connB.room.participants.values()].find(
    (p: RemoteParticipant) => p.identity === 'alice',
  );
  if (!remoteA) {
    remoteA = await waitForEvent<RemoteParticipant>(
      connB.room,
      'participantConnected',
      TIMEOUT.subscribe,
    );
  }

  const remoteB = await aSeesBPromise;

  return { connA, connB, remoteB, remoteA };
}

describe('Room connect/disconnect', () => {
  it('connects, verifies state, disconnects', async () => {
    const roomName = uniqueRoom();
    const { room, cleanup } = await connectToRoom('alice', roomName);

    try {
      expect(room.state).toBe('connected');
      expect(room.name).toBe(roomName);
      expect(room.sid).toBeTruthy();
      expect(room.localParticipant).toBeTruthy();
      expect(room.localParticipant.identity).toBe('alice');
    } finally {
      await cleanup();
    }
  });
});

describe('Participant discovery', () => {
  it('both participants see each other', async () => {
    const roomName = uniqueRoom();
    const { connA, connB, remoteB, remoteA } = await connectPair(roomName);

    try {
      expect(remoteB.identity).toBe('bob');
      expect(remoteA).toBeTruthy();
      expect(remoteA.identity).toBe('alice');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Error cases, provoked end to end', () => {
  // These drive the real failure rather than constructing an error object, so
  // they prove the whole path: server rejection -> native error payload ->
  // liftTwilioError -> the typed subclass a consumer catches.

  it.each([
    ['a malformed token', () => badTokens.malformed(), 'AccessTokenInvalidError', 20101],
    ['an expired token', () => badTokens.expired(), 'AccessTokenExpiredError', 20104],
    [
      'a token with no Video grant',
      () => badTokens.noVideoGrant(),
      'AccessTokenGrantsInvalidError',
      20106,
    ],
    [
      'a tampered signature',
      () => badTokens.badSignature(),
      'AccessTokenSignatureInvalidError',
      20107,
    ],
  ])('rejects %s with %s', async (_label, makeToken, expectedName, expectedCode) => {
    const error = await connect(await makeToken(), {
      name: uniqueRoom(),
      connectionTimeout: 20_000,
    }).then(
      room => {
        room.disconnect();
        room.dispose();
        throw new Error('connect unexpectedly succeeded');
      },
      (e: TwilioError) => e,
    );

    expect(error).toBeInstanceOf(TwilioError);
    expect(error.name).toBe(expectedName);
    expect(error.code).toBe(expectedCode);
  });

  it('disconnects the first participant when a duplicate identity joins', async () => {
    const roomName = uniqueRoom();

    const first = await connectToRoom('same-identity', roomName);
    // waitForEvent resolves the event's first argument, which for `disconnected`
    // is the Room; the error is the second.
    const evicted = new Promise<TwilioError | undefined>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timeout waiting for 'disconnected'")),
        TIMEOUT.subscribe,
      );
      first.room.once('disconnected', (_room, error) => {
        clearTimeout(timer);
        resolve(error);
      });
    });

    // The same identity joining evicts the earlier participant.
    const second = await connectToRoom('same-identity', roomName);

    try {
      const error = await evicted;
      expect(error).toBeInstanceOf(TwilioError);
      expect(error?.code).toBe(53205);
      expect(error?.name).toBe('ParticipantDuplicateIdentityError');
    } finally {
      await Promise.all([first.cleanup(), second.cleanup()]);
    }
  });

  it('rejects an oversize data-track message before it reaches the wire', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('oversize-probe');
    const conn = await connectToRoom('sender', roomName, { dataTracks: [dataTrack] });

    try {
      // 64 KB is rtc-cpp's kMaxMessageSize. Over it, the message was previously
      // discarded with no signal at all.
      expect(() => dataTrack.send(Buffer.alloc(64 * 1024 + 1))).toThrow(RangeError);
      // At the limit it is accepted, and reports its outcome.
      const result = await Promise.race([
        dataTrack.send(Buffer.alloc(64 * 1024)),
        sleep(TIMEOUT.mediaFlow).then(() => ({ ok: 'timeout' })),
      ]);
      expect(result).toHaveProperty('ok');
    } finally {
      await conn.cleanup();
    }
  });

  it('rejects invalid frame input against a live, publishing track', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('validation-probe');
    const conn = await connectToRoom('publisher', roomName, { videoTracks: [videoTrack] });

    try {
      const base = generateI420Frame(320, 240);
      // Validation applies on a connected, publishing track too - not only
      // before the encoder sink attaches.
      expect(() => videoTrack.write({ ...base, width: 321 })).toThrow(/must be even/);
      expect(() => videoTrack.write({ ...base, y: { ...base.y, data: Buffer.alloc(4) } })).toThrow(
        /smaller than stride/,
      );
      expect(() => videoTrack.write({ ...base, timestamp: -1 })).toThrow(/non-negative/);
      // A valid frame still goes through afterwards, so validation did not wedge it.
      expect(typeof videoTrack.write(base)).toBe('boolean');
    } finally {
      await conn.cleanup();
    }
  });
});

// test/h264/integration.test.ts covers the same rooms with enableH264(), where
// these 53404 outcomes don't hold.
describe('Codec-restricted Group Rooms, without enableH264()', () => {
  beforeAll(() => {
    expect(isH264Enabled()).toBe(false);
  });

  it('rejects a VP8 video publication in an H.264-only room with 53404', async () => {
    const room = await createGroupRoom({ videoCodecs: ['H264'] });
    onTestFinished(room.complete);
    expect(room.videoCodecs).toEqual(['H264']);
    const { connA, connB, remoteA } = await connectPair(room.name);
    try {
      const local = connA.room.localParticipant;
      // waitForEvent keeps only the first argument; the failing track is the second.
      const failed = new Promise<[TwilioError, LocalTrack | undefined]>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timeout waiting for 'trackPublicationFailed'")),
          TIMEOUT.subscribe,
        );
        local.once('trackPublicationFailed', (error, track) => {
          clearTimeout(timer);
          resolve([error, track]);
        });
      });
      const audioSubscribed = waitForEvent(remoteA, 'trackSubscribed', TIMEOUT.subscribe);
      // A test that fails before awaiting these would otherwise report their
      // later timeouts as unhandled rejections against whichever test runs next.
      failed.catch(() => {});
      audioSubscribed.catch(() => {});
      const video = createLocalVideoTrack('cam');
      local.publishTrack(video);
      local.publishTrack(createLocalAudioTrack('mic'));

      const [error, track] = await failed;
      expect(error).toBeInstanceOf(MediaNoSupportedCodecError);
      expect(error.code).toBe(53404);
      expect(track).toBe(video);
      await audioSubscribed;
      expect([...remoteA.tracks.values()].map(p => p.kind)).toEqual(['audio']);
      expect(local.videoTracks.size).toBe(0);
      expect(connA.room.state).toBe('connected');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('publishes and subscribes VP8 video in a VP8-only room', async () => {
    const room = await createGroupRoom({ videoCodecs: ['VP8'] });
    onTestFinished(room.complete);
    expect(room.videoCodecs).toEqual(['VP8']);
    const { connA, connB, remoteA } = await connectPair(room.name);
    const videoTrack = createLocalVideoTrack('cam');
    const trackPromise = waitForEvent<RemoteVideoTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(videoTrack);
    let pushInterval: NodeJS.Timeout | undefined;
    let iterator: ReturnType<RemoteVideoTrack['frames']> | undefined;
    try {
      const remoteTrack = await trackPromise;
      // Wait for renegotiation so the encoder sink attaches before frames are written.
      await sleep(TIMEOUT.negotiate);

      const receivedFrames: VideoFrame[] = [];
      iterator = remoteTrack.frames({ mode: 'queue', maxQueue: 8 });
      pushInterval = setInterval(() => {
        videoTrack.write(generateI420Frame(640, 480));
      }, 33);
      const framesPromise = (async () => {
        for await (const frame of iterator) {
          receivedFrames.push(frame);
          if (receivedFrames.length >= 1) break;
        }
      })();
      await Promise.race([
        framesPromise,
        sleep(TIMEOUT.mediaFlow).then(() => {
          throw new Error(`Only received ${receivedFrames.length} frames`);
        }),
      ]);
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);

      // Local video stats can be empty, or carry no codec, until the encoder has
      // sent packets, so poll rather than read once.
      let codecs: string[] = [];
      const deadline = Date.now() + TIMEOUT.mediaFlow;
      while (codecs.length === 0 && Date.now() < deadline) {
        const reports = await connA.room.getStats();
        codecs = reports.flatMap(r => r.localVideoTrackStats.map(s => s.codec)).filter(Boolean);
        if (codecs.length === 0) await sleep(250);
      }
      expect(codecs).toEqual(['VP8']);
    } finally {
      clearInterval(pushInterval);
      await iterator?.return?.();
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('leaves connect-time video unpublished in an H.264-only room, and audio still publishes', async () => {
    const room = await createGroupRoom({ videoCodecs: ['H264'] });
    onTestFinished(room.complete);
    expect(room.videoCodecs).toEqual(['H264']);
    const connB = await connectToRoom('bob', room.name);
    let connA: Awaited<ReturnType<typeof connectToRoom>> | undefined;
    try {
      // A missed event is never replayed, so listen before alice connects.
      const subscribed = waitForEvent<RemoteTrack>(
        connB.room,
        'trackSubscribed',
        TIMEOUT.subscribe,
      );
      // A test that fails before awaiting `subscribed` would otherwise report its
      // later timeout as an unhandled rejection against whichever test runs next.
      subscribed.catch(() => {});
      const cam = createLocalVideoTrack('cam');
      connA = await connectToRoom('alice', room.name, {
        videoTracks: [cam],
        audioTracks: [createLocalAudioTrack('mic')],
      });
      // Attached before awaiting anything else, which is all the docs promise.
      const local = connA.room.localParticipant;
      const failed = new Promise<[TwilioError, LocalTrack | undefined]>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timeout waiting for 'trackPublicationFailed'")),
          TIMEOUT.subscribe,
        );
        local.once('trackPublicationFailed', (error, track) => {
          clearTimeout(timer);
          resolve([error, track]);
        });
      });
      failed.catch(() => {});

      const [error, track] = await failed;
      expect(error).toBeInstanceOf(MediaNoSupportedCodecError);
      expect(error.code).toBe(53404);
      expect(track).toBe(cam);
      const republished = nextPublicationOutcome(local);
      expect(() => local.publishTrack(createLocalVideoTrack('cam'))).not.toThrow();
      const republishResult = await republished;
      expect(republishResult).toMatchObject({ trackName: 'cam' });
      expect('failed' in republishResult && republishResult.failed).toBeInstanceOf(
        MediaNoSupportedCodecError,
      );
      expect((await subscribed).kind).toBe('audio');
      const chat = nextPublicationOutcome(local);
      local.publishTrack(createLocalDataTrack('chat'));
      expect(await chat).toEqual({ published: 'chat' });
      // Let a late video publication show up before asserting its absence.
      await sleep(TIMEOUT.negotiate);

      const remoteAlice = [...connB.room.participants.values()].find(
        (p: RemoteParticipant) => p.identity === 'alice',
      );
      expect(connA.room.localParticipant.videoTracks.size).toBe(0);
      expect([...remoteAlice!.tracks.values()].map(p => p.kind).toSorted()).toEqual([
        'audio',
        'data',
      ]);
      expect(connA.room.state).toBe('connected');
    } finally {
      await Promise.all([connA?.cleanup(), connB.cleanup()]);
    }
  });

  /** The next `trackPublished` or `trackPublicationFailed` on `local`. */
  function nextPublicationOutcome(
    local: LocalParticipant,
  ): Promise<{ published: string } | { failed: TwilioError; trackName?: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        local.off('trackPublished', onPublished);
        local.off('trackPublicationFailed', onFailed);
        reject(new Error(`Timeout waiting for a publication outcome\n${describeLiveRooms()}`));
      }, TIMEOUT.subscribe);
      const onPublished = (pub: LocalTrackPublication) => {
        clearTimeout(timer);
        local.off('trackPublicationFailed', onFailed);
        resolve({ published: pub.trackName });
      };
      const onFailed = (error: TwilioError, track?: LocalTrack) => {
        clearTimeout(timer);
        local.off('trackPublished', onPublished);
        resolve({ failed: error, trackName: track?.name });
      };
      local.once('trackPublished', onPublished);
      local.once('trackPublicationFailed', onFailed);
    });
  }

  it('disconnects with MediaClientRemoteDescFailedError when video passed to connect() without audio is rejected', async () => {
    const room = await createGroupRoom({ videoCodecs: ['H264'] });
    onTestFinished(room.complete);
    const conn = await connectToRoom('alice', room.name, {
      videoTracks: [createLocalVideoTrack('rejected-video')],
    });
    onTestFinished(conn.cleanup);
    // Attached right after connect() resolves, which is all the docs promise.
    const disconnected = new Promise<TwilioError | undefined>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timeout waiting for 'disconnected'\n${describeLiveRooms()}`)),
        TIMEOUT.subscribe,
      );
      conn.room.once('disconnected', (_room, error) => {
        clearTimeout(timer);
        resolve(error);
      });
    });

    const error = await disconnected;

    expect(error).toBeInstanceOf(MediaClientRemoteDescFailedError);
    expect(error?.code).toBe(53402);
    expect(conn.room.state).toBe('disconnected');
  });

  it('publishes a data track after video published once connected was rejected', async () => {
    const room = await createGroupRoom({ videoCodecs: ['H264'] });
    onTestFinished(room.complete);
    const conn = await connectToRoom('alice', room.name);
    onTestFinished(conn.cleanup);
    const local = conn.room.localParticipant;
    const rejected = nextPublicationOutcome(local);
    local.publishTrack(createLocalVideoTrack('rejected-video'));
    const result = await rejected;
    expect(result).toMatchObject({ trackName: 'rejected-video' });
    expect('failed' in result && result.failed).toBeInstanceOf(MediaNoSupportedCodecError);

    const outcome = nextPublicationOutcome(local);
    expect(local.publishTrack(createLocalDataTrack('chat'))).toBe(true);

    expect(await outcome).toEqual({ published: 'chat' });
  });
});

describe('Multiple participants', () => {
  it('a third participant sees both existing publishers and their media', async () => {
    const roomName = uniqueRoom();
    const aliceVideo = createLocalVideoTrack('alice-cam');
    const bobVideo = createLocalVideoTrack('bob-cam');

    const { connA, connB } = await connectPair(roomName);
    connA.room.localParticipant.publishTrack(aliceVideo);
    connB.room.localParticipant.publishTrack(bobVideo);

    // Carol joins after both are already publishing.
    const carol = await connectToRoom('carol', roomName);

    try {
      const subscribed = new Map<string, RemoteVideoTrack>();
      for (const participant of carol.room.participants.values()) {
        await waitForSubscribed(participant, 1, TIMEOUT.subscribe);
        for (const publication of participant.videoTracks.values()) {
          if (publication.track) subscribed.set(publication.trackName, publication.track);
        }
      }
      expect([...subscribed.keys()].sort()).toEqual(['alice-cam', 'bob-cam']);
      expect(carol.room.participants.size).toBe(2);

      // Each publisher's frames reach Carol independently.
      await sleep(TIMEOUT.negotiate);
      const pushInterval = setInterval(() => {
        aliceVideo.write(generateI420Frame(640, 480));
        bobVideo.write(generateI420Frame(640, 480));
      }, 33);

      try {
        for (const [name, track] of subscribed) {
          const iterator = track.frames({ mode: 'latest', maxQueue: 1 });
          const first = await Promise.race([
            iterator.next(),
            sleep(TIMEOUT.mediaFlow).then(() => {
              throw new Error(`No frames from ${name}`);
            }),
          ]);
          expect((first as IteratorResult<VideoFrame>).done).toBe(false);
          await iterator.return?.();
        }
      } finally {
        clearInterval(pushInterval);
      }
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup(), carol.cleanup()]);
    }
  });
});

describe('connectionTimeout', () => {
  it('rejects with RoomConnectTimeoutError when the deadline passes first', async () => {
    // A real token against a real room, but a deadline far shorter than any
    // connect can complete in, so the timeout path is what settles the promise.
    const token = await generateToken('timeout-probe', uniqueRoom());
    const started = Date.now();

    await expect(connect(token, { connectionTimeout: 1 })).rejects.toThrow(/Timed out after 1 ms/);
    // It must reject on the deadline, not after the full connect attempt.
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('Backpressure under real media', () => {
  it('a slow consumer sheds frames, and the loss is counted and reported', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('backpressure-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteVideoTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(videoTrack);
    const remoteTrack = await trackPromise;

    await sleep(TIMEOUT.negotiate);

    const dropEvents: Array<{ count: number; sinceLastUs: number }> = [];
    remoteTrack.on('frameDropped', (count, sinceLastUs) => dropEvents.push({ count, sinceLastUs }));

    // maxQueue 1 with a consumer far slower than the 30fps publisher: frames
    // arriving behind the in-flight one must be shed, not buffered.
    const iterator = remoteTrack.frames({ mode: 'latest', maxQueue: 1 });

    const pushInterval = setInterval(() => {
      videoTrack.write(generateI420Frame(640, 480));
    }, 33);

    let consumed = 0;
    const loop = (async () => {
      for await (const frame of iterator) {
        consumed++;
        frame.close?.();
        // Deliberately slower than the publisher.
        await sleep(300);
        if (consumed >= 4) break;
      }
    })();

    try {
      await Promise.race([
        loop,
        sleep(20_000).then(() => {
          throw new Error(`Consumed only ${consumed} frames`);
        }),
      ]);

      const stats = remoteTrack.getStats();
      expect(stats.framesDelivered).toBeGreaterThanOrEqual(4);
      // A ~3fps consumer against a 30fps publisher must have shed frames.
      expect(stats.framesDropped).toBeGreaterThan(0);
      // The queue never grows past its bound; that is the whole point.
      expect(stats.queueDepth).toBeLessThanOrEqual(stats.maxQueue);
      expect(stats.maxQueue).toBe(1);

      // Loss is reported, not merely countable.
      await sleep(700); // let the coalescing window elapse
      expect(dropEvents.length).toBeGreaterThan(0);
      expect(dropEvents[0].count).toBeGreaterThan(0);
    } finally {
      clearInterval(pushInterval);
      await iterator.return?.();
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Video publish + receive', () => {
  it('B receives video frames from A', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('test-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteVideoTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(videoTrack);
    const remoteTrack = await trackPromise;

    // Wait for peer connection renegotiation so encoder sink attaches
    await sleep(TIMEOUT.negotiate);

    // Register frame callback, then start pushing
    // Read through the receive API: awaiting each frame is the
    // backpressure. 'queue' mode so a slow assertion loop does not shed the
    // frames this test is trying to count.
    const receivedFrames: VideoFrame[] = [];
    const iterator = remoteTrack.frames({ mode: 'queue', maxQueue: 8 });

    const pushInterval = setInterval(() => {
      videoTrack.write(generateI420Frame(640, 480));
    }, 33);

    const framesPromise = (async () => {
      for await (const frame of iterator) {
        receivedFrames.push(frame);
        if (receivedFrames.length >= 3) break;
      }
    })();

    try {
      await Promise.race([
        framesPromise,
        sleep(TIMEOUT.mediaFlow).then(() => {
          throw new Error(`Only received ${receivedFrames.length} frames`);
        }),
      ]);

      expect(receivedFrames.length).toBeGreaterThanOrEqual(3);
      const frame = receivedFrames[0];
      expect(frame.format).toBe('I420');
      expect(Buffer.isBuffer(frame.y.data)).toBe(true);
      expect(Buffer.isBuffer(frame.u.data)).toBe(true);
      expect(Buffer.isBuffer(frame.v.data)).toBe(true);
      expect(frame.width).toBeGreaterThan(0);
      expect(frame.height).toBeGreaterThan(0);
      // Microseconds as a plain number, per the frame contract.
      expect(typeof frame.timestamp).toBe('number');
      expect(Number.isFinite(frame.timestamp)).toBe(true);
      // SDK-generated per-track counter: must advance, unlike libwebrtc's
      // VideoFrame::id() which read 0 for every frame.
      const ids = receivedFrames.map(f => f.frameId);
      expect(ids[1]).toBeGreaterThan(ids[0]);
      expect(new Set(ids).size).toBe(ids.length);

      // Receive-side counters are populated.
      const stats = remoteTrack.getStats();
      expect(stats.framesDelivered).toBeGreaterThanOrEqual(3);
      expect(stats.maxQueue).toBe(8);

      // close() releases the planes and makes further reads throw.
      frame.close?.();
      expect(() => frame.y).toThrow(/closed/);
    } finally {
      clearInterval(pushInterval);
      await iterator.return?.();
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Audio publish + receive', () => {
  it('B receives audio samples from A', async () => {
    const roomName = uniqueRoom();
    const audioTrack = createLocalAudioTrack('test-mic');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteAudioTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(audioTrack);
    const remoteTrack = await trackPromise;

    await sleep(TIMEOUT.negotiate);

    const SAMPLE_RATE = 48000;
    const CHANNELS = 1;
    const FRAME_SIZE = 480;

    const receivedAudio: AudioFrame[] = [];
    const iterator = remoteTrack.frames({ mode: 'queue', maxQueue: 16 });

    const pushInterval = setInterval(() => {
      const samples = generateAudioSamples(FRAME_SIZE, SAMPLE_RATE, CHANNELS);
      // Audio publish is bounded now; at real-time cadence it should never reject.
      audioTrack.write({ pcm: samples, frames: FRAME_SIZE });
    }, 10);

    const audioPromise = (async () => {
      for await (const frame of iterator) {
        receivedAudio.push(frame);
        if (receivedAudio.length >= 5) break;
      }
    })();

    try {
      await Promise.race([
        audioPromise,
        sleep(TIMEOUT.mediaFlow).then(() => {
          throw new Error(`Only received ${receivedAudio.length} audio frames`);
        }),
      ]);

      expect(receivedAudio.length).toBeGreaterThanOrEqual(5);
      const frame = receivedAudio[0];
      expect(frame.format).toBe('PCM_S16LE');
      expect(Buffer.isBuffer(frame.pcm)).toBe(true);
      expect(frame.sampleRate).toBe(48000);
      expect(frame.channels).toBe(1);
      expect(frame.frames).toBeGreaterThan(0);
      expect(typeof frame.timestamp).toBe('number');

      const ids = receivedAudio.map(f => f.frameId);
      expect(ids[1]).toBeGreaterThan(ids[0]);

      // Publishing at real-time cadence must not trip publish backpressure.
      const writeStats = audioTrack.getWriteStats();
      expect(writeStats.framesWritten).toBeGreaterThan(0);
      expect(writeStats.framesDropped).toBe(0);
      // Audio does have a real send queue, unlike video.
      expect(writeStats.maxQueue).toBeGreaterThan(0);
    } finally {
      clearInterval(pushInterval);
      await iterator.return?.();
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Multiple tracks', () => {
  it('B receives both video and audio tracks from A', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('multi-cam');
    const audioTrack = createLocalAudioTrack('multi-mic');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const tracks: RemoteTrack[] = [];
    const tracksPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Only received ${tracks.length}/2 trackSubscribed events`));
      }, TIMEOUT.subscribe);

      remoteA.on('trackSubscribed', (track: RemoteTrack) => {
        tracks.push(track);
        if (tracks.length >= 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    connA.room.localParticipant.publishTrack(videoTrack);
    connA.room.localParticipant.publishTrack(audioTrack);

    await tracksPromise;

    try {
      expect(tracks.length).toBe(2);
      const names = tracks.map(t => t.name).sort();
      expect(names).toEqual(['multi-cam', 'multi-mic']);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('RemoteDataTrack delivery options', () => {
  const deliveryCases = [
    {
      name: 'maxRetransmits and ordered',
      options: { name: 'retransmit-chat', maxRetransmits: 3, ordered: false },
      expected: { maxRetransmits: 3, maxPacketLifeTime: null, reliable: false, ordered: false },
    },
    {
      name: 'maxPacketLifeTime',
      options: { name: 'lifetime-chat', maxPacketLifeTime: 500 },
      expected: { maxRetransmits: null, maxPacketLifeTime: 500, reliable: false, ordered: true },
    },
    {
      name: 'neither limit',
      options: { name: 'reliable-chat' },
      expected: { maxRetransmits: null, maxPacketLifeTime: null, reliable: true, ordered: true },
    },
    {
      // A subscribed track reports 65535 the same way it reports an unset limit, so the
      // value does not survive the wire. `reliable` is read separately and stays accurate.
      name: 'a maxPacketLifeTime of 65535',
      options: { name: 'max-lifetime-chat', maxPacketLifeTime: 65535 },
      expected: { maxRetransmits: null, maxPacketLifeTime: null, reliable: false, ordered: true },
    },
  ];

  // Delivery options are per-track, so one publisher carries every case at once
  // and the cases share a single room rather than connecting one each.
  const subscribed = new Map<string, RemoteDataTrack>();
  const connections: Array<{ cleanup: () => Promise<void> }> = [];

  beforeAll(async () => {
    const { connA, connB, remoteA } = await connectPair(uniqueRoom());
    connections.push(connA, connB);
    const tracksPromise = waitForEvents<RemoteDataTrack>(
      remoteA,
      'trackSubscribed',
      deliveryCases.length,
      TIMEOUT.subscribe,
    );
    for (const { options } of deliveryCases) {
      connA.room.localParticipant.publishTrack(createLocalDataTrack(options));
    }
    for (const track of await tracksPromise) {
      subscribed.set(track.name, track);
    }
  }, 2 * TIMEOUT.subscribe);

  afterAll(() => Promise.all(connections.map(c => c.cleanup())));

  it.each(deliveryCases)('carries $name from the publisher', ({ options, expected }) => {
    const track = subscribed.get(options.name);
    if (!track) {
      throw new Error(`no track subscribed for '${options.name}'`);
    }
    expect(track.maxRetransmits).toBe(expected.maxRetransmits);
    expect(track.maxPacketLifeTime).toBe(expected.maxPacketLifeTime);
    expect(track.reliable).toBe(expected.reliable);
    expect(track.ordered).toBe(expected.ordered);
  });
});

describe('Data track send/receive', () => {
  it('Bob receives string and Buffer messages from Alice', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('chat');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteDataTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(dataTrack);
    const remoteDataTrack = await trackPromise;

    await sleep(TIMEOUT.negotiate);

    const received: (string | Buffer)[] = [];
    const messagesPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Only received ${received.length}/2 messages`));
      }, TIMEOUT.mediaFlow);

      remoteDataTrack.on('message', (data: string | Buffer) => {
        received.push(data);
        if (received.length >= 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    dataTrack.send('hello');
    dataTrack.send(Buffer.from([0xde, 0xad]));

    await messagesPromise;

    try {
      expect(received.length).toBe(2);
      expect(received[0]).toBe('hello');
      expect(Buffer.isBuffer(received[1])).toBe(true);
      expect((received[1] as Buffer)[0]).toBe(0xde);
      expect((received[1] as Buffer)[1]).toBe(0xad);
    } finally {
      remoteDataTrack.removeAllListeners('message');
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  // dataTracks is rebuilt fresh on every read, the same as videoTracks and
  // audioTracks, so a second read must not steal message delivery away from a
  // RemoteDataTrack obtained from an earlier one.
  it('keeps delivering messages to an earlier reference after dataTracks is read again', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('chat');
    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteDataTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(dataTrack);
    const remoteDataTrack = await trackPromise;
    await sleep(TIMEOUT.negotiate);

    const received: unknown[] = [];
    const messageReceived = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Timeout waiting for message')),
        TIMEOUT.mediaFlow,
      );
      remoteDataTrack.on('message', (data: string | Buffer) => {
        received.push(data);
        clearTimeout(timeout);
        resolve();
      });
    });

    // A typical app reads this to enumerate a participant's tracks.
    void [...remoteA.dataTracks.values()];

    try {
      dataTrack.send('still listening');
      await messageReceived;
      expect(received).toEqual(['still listening']);
    } finally {
      remoteDataTrack.removeAllListeners('message');
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Data track receive queue', () => {
  it('keeps only the newest 1024 messages while the event loop is blocked', async () => {
    const total = 1100;
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('flood');
    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteDataTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(dataTrack);
    const remoteDataTrack = await trackPromise;
    await sleep(TIMEOUT.negotiate);

    const droppedReported: number[] = [];
    const onWarning = (warning: Error & { code?: string }) => {
      if (warning.code !== 'TWILIO_VIDEO_DATA_TRACK_MESSAGES_DROPPED') return;
      droppedReported.push(Number(/\b(\d+)\b/.exec(warning.message)?.[1]));
    };
    process.on('warning', onWarning);

    const received: string[] = [];
    let onLast: () => void = () => {};
    const lastReceived = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Last message never arrived; received ${received.length}`)),
        TIMEOUT.mediaFlow,
      );
      onLast = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
    remoteDataTrack.on('message', (data: string | Buffer) => {
      received.push(String(data));
      if (data === String(total - 1)) onLast();
    });

    try {
      for (let i = 0; i < total; i++) void dataTrack.send(String(i));
      // Nothing is delivered to JS until this returns, so every message that
      // arrives meanwhile waits in the native receive queue.
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        // Block the event loop.
      }
      await lastReceived;
      // Drops are reported after a 500 ms coalescing window.
      await sleep(1000);

      const expected = Array.from({ length: 1024 }, (_, i) => String(total - 1024 + i));
      expect(received).toEqual(expected);
      expect(droppedReported).toEqual([total - 1024]);
    } finally {
      process.off('warning', onWarning);
      remoteDataTrack.removeAllListeners('message');
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  // Each dataTracks read builds another native track object, which the track
  // registry discards in favor of the cached RemoteDataTrack. Until it is
  // collected it must not queue its own copy of every message.
  it('queues messages only for a native track object that has a listener', async () => {
    const total = 100;
    const extraReads = 60;
    // Small enough to arrive within the 5 s stall.
    const payload = 'x'.repeat(8 * 1024);
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('flood');
    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent<RemoteDataTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(dataTrack);
    const remoteDataTrack = await trackPromise;
    await sleep(TIMEOUT.negotiate);

    // Held here so garbage collection cannot free them during the test.
    const native = (remoteA as unknown as { _native: { dataTracks: unknown[] } })._native;
    const extra = Array.from({ length: extraReads }, () => native.dataTracks);

    let received = 0;
    const lastReceived = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Last message never arrived; received ${received}`)),
        TIMEOUT.mediaFlow,
      );
      remoteDataTrack.on('message', () => {
        if (++received < total) return;
        clearTimeout(timeout);
        resolve();
      });
    });

    try {
      const before = process.memoryUsage().rss;
      for (let i = 0; i < total; i++) void dataTrack.send(payload);
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        // Block the event loop so every message waits in the native queues.
      }
      const growth = process.memoryUsage().rss - before;
      await lastReceived;

      // The listener's own queue holds 100 x 8 KB, under 1 MB. A queue for
      // each extra object adds tens of MB.
      expect(extra).toHaveLength(extraReads);
      expect(growth / (1024 * 1024)).toBeLessThan(8);
    } finally {
      remoteDataTrack.removeAllListeners('message');
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('participantDisconnected', () => {
  it('Alice receives participantDisconnected when Bob leaves', async () => {
    const roomName = uniqueRoom();
    const { connA, connB } = await connectPair(roomName);

    const disconnectPromise = waitForEvent<RemoteParticipant>(
      connA.room,
      'participantDisconnected',
      TIMEOUT.subscribe,
    );
    connB.room.disconnect();
    const participant = await disconnectPromise;

    try {
      expect(participant.identity).toBe('bob');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('survives room.dispose() called from the participantDisconnected handler', async () => {
    const roomName = uniqueRoom();
    const { connA, connB } = await connectPair(roomName);

    // Listeners run in registration order, so the dispose happens before the
    // waiter below resolves.
    connA.room.once('participantDisconnected', () => connA.room.dispose());
    const disconnected = waitForEvent<RemoteParticipant>(
      connA.room,
      'participantDisconnected',
      TIMEOUT.subscribe,
    );

    try {
      connB.room.disconnect();
      const participant = await disconnected;

      expect(participant.identity).toBe('bob');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('LocalParticipant observer events', () => {
  it('trackPublished emits a LocalTrackPublication carrying the live track and unpublish()', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('observer-cam');

    const { connA, connB } = await connectPair(roomName);

    const publishedPromise = waitForEvent<LocalVideoTrackPublication>(
      connA.room.localParticipant,
      'trackPublished',
      TIMEOUT.subscribe,
    );

    connA.room.localParticipant.publishTrack(videoTrack);
    const publication = await publishedPromise;

    try {
      // Assert the EVENT ARGUMENT itself (not a Map lookup) satisfies the contract.
      expect(publication).toBeInstanceOf(LocalVideoTrackPublication);
      expect(publication.trackName).toBe('observer-cam');
      expect(publication.trackSid).toBeTruthy();
      expect(publication.track).toBe(videoTrack);
      expect(typeof publication.unpublish).toBe('function');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('RemoteParticipant trackPublished/trackUnpublished', () => {
  it('Bob receives trackPublished when Alice publishes, trackUnpublished when she unpublishes', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('pub-event-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const publishedPromise = waitForEvent<RemoteVideoTrackPublication>(
      remoteA,
      'trackPublished',
      TIMEOUT.subscribe,
    );
    const subscribedPromise = waitForEvent(remoteA, 'trackSubscribed', TIMEOUT.subscribe);

    connA.room.localParticipant.publishTrack(videoTrack);
    const publication = await publishedPromise;

    expect(publication.trackName).toBe('pub-event-cam');
    expect(publication.trackSid).toBeTruthy();
    // The kind is what routes the payload to a typed publication, so this
    // fails if the native layer stops sending a full publication.
    expect(publication).toBeInstanceOf(RemoteVideoTrackPublication);
    expect(publication.isTrackEnabled).toBe(true);

    // Wait for subscription to complete before unpublishing
    await subscribedPromise;

    const unpublishedPromise = waitForEvent<{ trackName: string }>(
      remoteA,
      'trackUnpublished',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.unpublishTrack(videoTrack);
    const unpubResult = await unpublishedPromise;

    try {
      expect(unpubResult.trackName).toBe('pub-event-cam');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Track publish/unpublish lifecycle', () => {
  it('published track appears in localParticipant.videoTracks, disappears after unpublish', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('lifecycle-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    // videoTracks lists a track only once the server confirms the publish,
    // which can arrive after Bob's subscription.
    const trackPromise = Promise.all([
      waitForEvent(remoteA, 'trackSubscribed', TIMEOUT.subscribe),
      waitForEvent(connA.room.localParticipant, 'trackPublished', TIMEOUT.subscribe),
    ]);
    connA.room.localParticipant.publishTrack(videoTrack);
    await trackPromise;

    try {
      const pubs = connA.room.localParticipant.videoTracks;
      expect(pubs.size).toBeGreaterThanOrEqual(1);
      expect([...pubs.values()].some(p => p.trackName === 'lifecycle-cam')).toBe(true);

      const unsubPromise = waitForEvent(remoteA, 'trackUnsubscribed', TIMEOUT.subscribe);
      connA.room.localParticipant.unpublishTrack(videoTrack);
      await unsubPromise;

      const pubsAfter = connA.room.localParticipant.videoTracks;
      expect([...pubsAfter.values()].some(p => p.trackName === 'lifecycle-cam')).toBe(false);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('participants Map + participant state', () => {
  it('participants is a Map keyed by SID with correct state', async () => {
    const roomName = uniqueRoom();
    const { connA, connB, remoteA } = await connectPair(roomName);

    try {
      expect(connA.room.participants).toBeInstanceOf(Map);
      expect(connA.room.participants.size).toBeGreaterThanOrEqual(1);

      const bobFromMap = [...connA.room.participants.values()].find(p => p.identity === 'bob');
      expect(bobFromMap).toBeTruthy();
      expect(connA.room.participants.get(bobFromMap!.sid)).toBeTruthy();

      expect(connA.room.localParticipant.state).toBe('connected');
      expect(remoteA.state).toBe('connected');
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('networkQualityLevel', () => {
  it('networkQualityLevelChanged fires and matches property', async () => {
    const roomName = uniqueRoom();
    const connA = await connectToRoom('alice', roomName, { networkQuality: true });
    // The first level can arrive before a second participant finishes connecting, and the event
    // does not fire again while the level holds, so listen before bob joins.
    const levelPromise = waitForEvent<number>(
      connA.room.localParticipant,
      'networkQualityLevelChanged',
      TIMEOUT.subscribe,
    );
    let connB: Awaited<ReturnType<typeof connectToRoom>> | undefined;
    try {
      connB = await connectToRoom('bob', roomName, { networkQuality: true });
      const level = await levelPromise;

      expect(typeof level).toBe('number');
      expect(level).toBeGreaterThanOrEqual(1);
      expect(level).toBeLessThanOrEqual(5);
      expect(level).toBe(connA.room.localParticipant.networkQualityLevel);
    } finally {
      await Promise.all([connA.cleanup(), connB?.cleanup()]);
    }
  });
});

describe('dominantSpeaker', () => {
  it('dominantSpeakerChanged fires when participant has audio', async () => {
    const roomName = uniqueRoom();
    const audioTrack = createLocalAudioTrack('dominant-mic');

    const { connA, connB } = await connectPair(roomName, {
      enableDominantSpeaker: true,
    });

    connA.room.localParticipant.publishTrack(audioTrack);

    // Push audio so Alice becomes dominant speaker
    await sleep(TIMEOUT.negotiate);
    const pushInterval = setInterval(() => {
      const samples = generateAudioSamples(480, 48000, 1);
      audioTrack.write({
        pcm: samples,
        frames: 480,
      });
    }, 10);

    try {
      const speaker = await waitForEvent<RemoteParticipant>(
        connB.room,
        'dominantSpeakerChanged',
        TIMEOUT.subscribe,
      );

      expect(speaker).toBeTruthy();
      expect(speaker.identity).toBe('alice');
      expect(connB.room.dominantSpeaker).toBeTruthy();
      expect(connB.room.dominantSpeaker!.identity).toBe('alice');
    } finally {
      clearInterval(pushInterval);
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('LocalTrackPublication', () => {
  it('trackPublished returns publication with correct properties and track reference', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('pub-props-cam');
    const { connA, connB } = await connectPair(roomName);

    const publishedPromise = waitForEvent<{ trackName: string; trackSid: string }>(
      connA.room.localParticipant,
      'trackPublished',
      TIMEOUT.subscribe,
    );
    connA.room.localParticipant.publishTrack(videoTrack);
    const published = await publishedPromise;

    try {
      expect(published.trackSid).toMatch(/^MT/);
      expect(published.trackName).toBe('pub-props-cam');

      const pub = connA.room.localParticipant.tracks.get(published.trackSid);
      expect(pub).toBeTruthy();
      expect(pub!.track).toBe(videoTrack);
      expect(pub!.kind).toBe('video');
      expect(pub!.isTrackEnabled).toBe(true);

      expect(connA.room.localParticipant.videoTracks.get(published.trackSid)).toBeTruthy();
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('publishTracks / unpublishTracks', () => {
  it('batch publish adds publications to .tracks, batch unpublish removes them', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('batch-cam');
    const audioTrack = createLocalAudioTrack('batch-mic');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const publishedEvents: { trackSid: string }[] = [];
    const publishedPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Only ${publishedEvents.length}/2 trackPublished events`)),
        TIMEOUT.subscribe,
      );
      connA.room.localParticipant.on('trackPublished', (pub: { trackSid: string }) => {
        publishedEvents.push(pub);
        if (publishedEvents.length == 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    connA.room.localParticipant.publishTracks([videoTrack, audioTrack]);
    await publishedPromise;

    try {
      for (const pub of publishedEvents) {
        expect(connA.room.localParticipant.tracks.get(pub.trackSid)).toBeTruthy();
      }

      const unsubEvents: unknown[] = [];
      const unsubPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`Only ${unsubEvents.length}/2 trackUnsubscribed events`)),
          TIMEOUT.subscribe,
        );
        remoteA.on('trackUnsubscribed', (track: unknown) => {
          unsubEvents.push(track);
          if (unsubEvents.length >= 2) {
            clearTimeout(timeout);
            resolve();
          }
        });
      });

      // trackPublished only confirms the local publish. Unpublishing before the
      // subscriber has subscribed leaves nothing to unsubscribe, so wait for
      // both subscriptions first. Wait on publication STATE, not on events: a
      // subscription that completes before the listener attaches is not
      // replayed, so counting events can never reach two.
      await waitForSubscribed(remoteA, 2, TIMEOUT.subscribe);

      connA.room.localParticipant.unpublishTracks([videoTrack, audioTrack]);
      await unsubPromise;

      for (const pub of publishedEvents) {
        expect(connA.room.localParticipant.tracks.has(pub.trackSid)).toBe(false);
      }
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Room-level track event bubbling', () => {
  it('room emits trackSubscribed with track and participant', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('bubble-cam');

    const { connA, connB } = await connectPair(roomName);

    const bubblePromise = new Promise<{
      track: RemoteTrack;
      participant: RemoteParticipant;
    }>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Timeout waiting for room trackSubscribed')),
        TIMEOUT.subscribe,
      );
      connB.room.on('trackSubscribed', (track, _publication, participant) => {
        clearTimeout(timeout);
        resolve({ track, participant });
      });
    });

    connA.room.localParticipant.publishTrack(videoTrack);
    const { track, participant } = await bubblePromise;

    try {
      expect(track.sid).toBeTruthy();
      expect(participant.identity).toBe('alice');

      // Verify the track is accessible via the participant's publication Map
      const remotePub = participant.videoTracks.get(track.sid);
      expect(remotePub).toBeTruthy();
      expect(remotePub!.track?.sid).toBe(track.sid);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Late joiner into a populated room', () => {
  it('reports tracks a peer published before we joined as subscribed', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('late-cam');
    const audioTrack = createLocalAudioTrack('late-mic');

    const connA = await connectToRoom('alice', roomName, {
      videoTracks: [videoTrack],
      audioTracks: [audioTrack],
    });
    const connB = await connectToRoom('bob', roomName);

    try {
      const alice = [...connB.room.participants.values()].find(p => p.identity === 'alice');
      expect(alice).toBeDefined();
      await waitForSubscribed(alice!, 2, TIMEOUT.subscribe);
      const kinds = [...alice!.tracks.values()].map(publication => publication.track?.kind);
      expect(kinds.toSorted()).toEqual(['audio', 'video']);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('emits trackDisabled and trackEnabled for a peer already in the room', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('late-toggle-cam');

    const connA = await connectToRoom('alice', roomName, { videoTracks: [videoTrack] });
    const connB = await connectToRoom('bob', roomName);

    const disabled = waitForEvent(connB.room, 'trackDisabled', TIMEOUT.subscribe);
    const enabled = waitForEvent(connB.room, 'trackEnabled', TIMEOUT.subscribe);

    try {
      videoTrack.enabled = false;
      expect(await disabled).toBeInstanceOf(RemoteVideoTrackPublication);
      videoTrack.enabled = true;
      expect(await enabled).toBeInstanceOf(RemoteVideoTrackPublication);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('enableAutomaticSubscription: false', () => {
  it("subscribes to none of a peer's audio, video or data tracks", async () => {
    const roomName = uniqueRoom();
    const connA = await connectToRoom('alice', roomName, {
      videoTracks: [createLocalVideoTrack('no-auto-cam')],
      audioTracks: [createLocalAudioTrack('no-auto-mic')],
      dataTracks: [createLocalDataTrack('no-auto-data')],
    });
    const connB = await connectToRoom('bob', roomName, { enableAutomaticSubscription: false });
    const bobEvents: string[] = [];
    connB.room.on('trackSubscribed', track => bobEvents.push(`trackSubscribed ${track.kind}`));
    connB.room.on('trackSubscriptionFailed', (_e, pub) =>
      bobEvents.push(`trackSubscriptionFailed ${pub.kind}`),
    );
    // Carol joins after Bob with the default, so once she is subscribed to all
    // three tracks Bob has had at least as long to subscribe.
    const connC = await connectToRoom('carol', roomName);

    try {
      const aliceForCarol = [...connC.room.participants.values()].find(p => p.identity === 'alice');
      expect(aliceForCarol, 'carol sees alice').toBeDefined();
      await waitForSubscribed(aliceForCarol!, 3, TIMEOUT.subscribe);

      const aliceForBob = [...connB.room.participants.values()].find(p => p.identity === 'alice');
      expect(aliceForBob, 'bob sees alice').toBeDefined();
      const pubs = [...aliceForBob!.tracks.values()];
      expect(pubs.map(p => p.kind).toSorted(), 'publications bob sees').toEqual([
        'audio',
        'data',
        'video',
      ]);
      expect(
        pubs.filter(p => p.isSubscribed).map(p => p.kind),
        'kinds bob is subscribed to',
      ).toEqual([]);
      expect(bobEvents).toEqual([]);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup(), connC.cleanup()]);
    }
  });
});

describe('RemoteTrackPublication', () => {
  it('remote videoTracks Map has publication with correct properties after subscription', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('remote-pub-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    // Wait for trackPublished on local side to get the trackSid
    const publishedPromise = waitForEvent<LocalVideoTrackPublication>(
      connA.room.localParticipant,
      'trackPublished',
      TIMEOUT.subscribe,
    );
    const subscribedPromise = waitForEvent<RemoteVideoTrack>(
      remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );

    connA.room.localParticipant.publishTrack(videoTrack);
    const [published, remoteTrack] = await Promise.all([publishedPromise, subscribedPromise]);

    try {
      const pub = remoteA.videoTracks.get(published.trackSid);
      expect(pub).toBeTruthy();
      expect(pub!.kind).toBe('video');
      expect(pub!.isSubscribed).toBe(true);
      expect(pub!.track?.sid).toBe(remoteTrack.sid);
      expect(pub!.trackSid).toBe(published.trackSid);
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });
});

describe('Room.getStats()', () => {
  it('returns stats reports with correct shape for published tracks', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('stats-cam');
    const audioTrack = createLocalAudioTrack('stats-mic');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const tracksSubscribed: unknown[] = [];
    const tracksPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Only ${tracksSubscribed.length}/2 trackSubscribed events`)),
        TIMEOUT.subscribe,
      );
      remoteA.on('trackSubscribed', (track: unknown) => {
        tracksSubscribed.push(track);
        if (tracksSubscribed.length >= 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    connA.room.localParticipant.publishTrack(videoTrack);
    connA.room.localParticipant.publishTrack(audioTrack);
    await tracksPromise;

    await sleep(TIMEOUT.negotiate);

    // Push media so stats accumulate
    const pushInterval = setInterval(() => {
      videoTrack.write(generateI420Frame(640, 480));
      audioTrack.write({
        pcm: generateAudioSamples(480, 48000, 1),
        frames: 480,
      });
    }, 33);

    await sleep(3_000);

    try {
      const reports: StatsReport[] = await connA.room.getStats();

      expect(Array.isArray(reports)).toBe(true);
      expect(reports.length).toBeGreaterThan(0);

      const report = reports[0];
      expect(typeof report.peerConnectionId).toBe('string');
      expect(Array.isArray(report.localAudioTrackStats)).toBe(true);
      expect(Array.isArray(report.localVideoTrackStats)).toBe(true);
      expect(Array.isArray(report.remoteAudioTrackStats)).toBe(true);
      expect(Array.isArray(report.remoteVideoTrackStats)).toBe(true);

      // Verify local video stats shape + accuracy
      if (report.localVideoTrackStats.length > 0) {
        const vs = report.localVideoTrackStats[0];
        expect(typeof vs.codec).toBe('string');
        expect(typeof vs.packetsLost).toBe('number');
        expect(typeof vs.ssrc).toBe('string');
        expect(typeof vs.timestamp).toBe('number');
        expect(vs.timestamp).toBeGreaterThan(0);
        expect(typeof vs.bytesSent).toBe('number');
        expect(typeof vs.packetsSent).toBe('number');
        expect(typeof vs.roundTripTime).toBe('number');
        expect(vs.dimensions).toBeDefined();
        expect(typeof vs.dimensions.width).toBe('number');
        expect(typeof vs.dimensions.height).toBe('number');
        expect(vs.captureDimensions).toBeDefined();
        expect(typeof vs.captureFrameRate).toBe('number');
        expect(typeof vs.frameRate).toBe('number');
        expect(typeof vs.framesEncoded).toBe('number');
        expect(vs.bytesSent).toBeGreaterThan(0);
        expect(vs.packetsSent).toBeGreaterThan(0);
      }

      // Verify local audio stats shape + accuracy
      if (report.localAudioTrackStats.length > 0) {
        const as = report.localAudioTrackStats[0];
        expect(typeof as.audioLevel).toBe('number');
        expect(typeof as.jitter).toBe('number');
        expect(typeof as.bytesSent).toBe('number');
        expect(as.bytesSent).toBeGreaterThan(0);
      }
    } finally {
      clearInterval(pushInterval);
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('returns remote track stats for the subscriber', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('remote-stats-cam');

    const { connA, connB, remoteA } = await connectPair(roomName);

    const trackPromise = waitForEvent(remoteA, 'trackSubscribed', TIMEOUT.subscribe);
    connA.room.localParticipant.publishTrack(videoTrack);
    await trackPromise;

    await sleep(TIMEOUT.negotiate);

    const pushInterval = setInterval(() => {
      videoTrack.write(generateI420Frame(640, 480));
    }, 33);

    await sleep(3_000);

    try {
      const reports: StatsReport[] = await connB.room.getStats();
      expect(reports.length).toBeGreaterThan(0);

      const report = reports[0];
      if (report.remoteVideoTrackStats.length > 0) {
        const rvs = report.remoteVideoTrackStats[0];
        expect(typeof rvs.bytesReceived).toBe('number');
        expect(typeof rvs.packetsReceived).toBe('number');
        expect(typeof rvs.dimensions.width).toBe('number');
        expect(typeof rvs.frameRate).toBe('number');
        expect(rvs.bytesReceived).toBeGreaterThan(0);
        expect(rvs.packetsReceived).toBeGreaterThan(0);
      }
    } finally {
      clearInterval(pushInterval);
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  it('rejects when room is disconnected', async () => {
    const roomName = uniqueRoom();
    const { room, cleanup } = await connectToRoom('alice', roomName);

    const disconnectedPromise = waitForEvent(room, 'disconnected', 5_000);
    room.disconnect();
    await disconnectedPromise;

    await expect(room.getStats()).rejects.toThrow(/disconnected/i);
    await cleanup();
  });

  it('rejects a call made after disconnect() but before disconnected fires', async () => {
    const roomName = uniqueRoom();
    const { room, cleanup } = await connectToRoom('alice', roomName);

    room.disconnect();
    expect(room.state).not.toBe('disconnected');
    await expect(room.getStats()).rejects.toThrow(/disconnected/i);
    await cleanup();
  });

  it('returns empty stats arrays when no tracks are published', async () => {
    const roomName = uniqueRoom();
    const { connA, connB } = await connectPair(roomName);

    try {
      const reports: StatsReport[] = await connA.room.getStats();
      expect(Array.isArray(reports)).toBe(true);
      if (reports.length > 0) {
        expect(reports[0].localVideoTrackStats).toEqual([]);
        expect(reports[0].localAudioTrackStats).toEqual([]);
      }
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  // Repeated getStats followed by a clean dispose: guards against pending stats
  // observers accumulating instead of being released on completion.
  it('handles many sequential getStats calls and disposes cleanly', async () => {
    const roomName = uniqueRoom();
    const { connA, connB } = await connectPair(roomName);

    try {
      for (let i = 0; i < 25; i++) {
        const reports: StatsReport[] = await connA.room.getStats();
        expect(Array.isArray(reports)).toBe(true);
      }
    } finally {
      await Promise.all([connA.cleanup(), connB.cleanup()]);
    }
  });

  // Dispose with stats calls in flight: exercises cancelAll() against a
  // non-empty observer set. cleanup() disposes in the same tick, so no native
  // result can arrive first and every call rejects at dispose().
  it('disposes cleanly while getStats calls are in flight', async () => {
    const roomName = uniqueRoom();
    const { connA, connB } = await connectPair(roomName);

    // Handled from the start, so a rejection during cleanup isn't reported as unhandled.
    const settled = Promise.allSettled(Array.from({ length: 3 }, () => connA.room.getStats()));

    try {
      await connA.cleanup();
      expect(connA.room.state).toBe('disconnected');
      expect((await settled).map(result => result.status)).toEqual([
        'rejected',
        'rejected',
        'rejected',
      ]);
    } finally {
      await connB.cleanup();
    }
  });
});

// macOS-only: verifies main-queue callbacks are delivered (getStats resolves).
describe('macOS main-queue pump (CFRunLoop)', () => {
  it.skipIf(process.platform !== 'darwin')(
    'delivers main-queue callbacks (getStats resolves)',
    async () => {
      const roomName = uniqueRoom();
      const { connA, connB } = await connectPair(roomName);

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('getStats did not resolve — main-queue pump stalled')),
          5_000,
        );
      });

      try {
        const reports = await Promise.race([connA.room.getStats(), timeout]);
        expect(Array.isArray(reports)).toBe(true);
      } finally {
        clearTimeout(timer);
        await Promise.all([connA.cleanup(), connB.cleanup()]);
      }
    },
  );
});

describe('RemoteVideoTrack.setContentPreferences', () => {
  let pair: Awaited<ReturnType<typeof connectPair>> | undefined;
  let remoteTrack: RemoteVideoTrack;

  beforeAll(async () => {
    // setContentPreferences throws unless the room was connected with a bandwidthProfile.
    pair = await connectPair(uniqueRoom(), { bandwidthProfile: { video: {} } });
    const subscribed = waitForEvent<RemoteVideoTrack>(
      pair.remoteA,
      'trackSubscribed',
      TIMEOUT.subscribe,
    );
    pair.connA.room.localParticipant.publishTrack(createLocalVideoTrack('content-prefs-cam'));
    remoteTrack = await subscribed;
  }, TIMEOUT.subscribe + 5_000);

  afterAll(() => {
    if (!pair) return;
    return Promise.all([pair.connA.cleanup(), pair.connB.cleanup()]);
  });

  const cases: { name: string; input: VideoContentPreferences; error: RegExp }[] = [
    {
      name: 'non-object renderDimensions',
      // @ts-expect-error renderDimensions is intentionally invalid
      input: { renderDimensions: 123 },
      error: /renderDimensions must be an object/,
    },
    {
      name: 'missing height',
      // @ts-expect-error height is intentionally missing
      input: { renderDimensions: { width: 320 } },
      error: /numeric width and height/,
    },
    {
      name: 'non-positive width',
      input: { renderDimensions: { width: 0, height: 240 } },
      error: /positive integers/,
    },
    {
      name: 'non-integer width',
      input: { renderDimensions: { width: 320.5, height: 240 } },
      error: /positive integers/,
    },
  ];

  it.each(cases)('throws $name', ({ input, error }) => {
    expect(() => remoteTrack.setContentPreferences(input)).toThrow(error);
  });

  it('accepts valid renderDimensions', () => {
    expect(() =>
      remoteTrack.setContentPreferences({ renderDimensions: { width: 320, height: 240 } }),
    ).not.toThrow();
  });
});

describe('Error paths', () => {
  it('connect rejects with invalid token', async () => {
    await expect(connect('invalid-token', { name: uniqueRoom() })).rejects.toThrow();
  });

  // Runs in a child process: an exception escaping the native call ends the
  // process, which would otherwise take the test runner with it.
  // 2 ** 32 would read as 0 if the bitrate were truncated to 32 bits.
  it.each([500_000, 2 ** 32])(
    'setEncodingParameters with maxVideoBitrate %d on an auto-mode Room throws TypeError',
    async bitrate => {
      const roomName = uniqueRoom();
      const script = `
      const sdk = require('./dist/index.cjs');
      const guard = setTimeout(() => {
        console.error('timed out with the process still held');
        process.exit(2);
      }, 30000).unref();
      (async () => {
        const room = await sdk.connect(process.env.TOKEN, {
          name: process.env.ROOM,
          videoEncodingMode: 'auto',
        });
        try {
          room.localParticipant.setEncodingParameters({ maxVideoBitrate: Number(process.env.BITRATE) });
          console.log('result: did not throw');
        } catch (err) {
          console.log('result: ' + err.constructor.name + ': ' + err.message);
        }
        room.dispose();
        clearTimeout(guard);
      })().catch(err => {
        console.error(err);
        process.exit(3);
      });
    `;
      const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const child = spawn(process.execPath, ['-e', script], {
        cwd: root,
        env: {
          ...process.env,
          TOKEN: await generateToken('alice', roomName),
          ROOM: roomName,
          BITRATE: String(bitrate),
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      const { code, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>(resolve => {
        const timer = setTimeout(() => child.kill(), 45_000);
        // 'close', not 'exit': it fires only after stdout has been read in full.
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

      const detail = `stdout:\n${stdout}\nchild stderr (tail):\n${stderr.slice(-2000)}`;
      expect({ code, signal }, detail).toEqual({ code: 0, signal: null });
      // rtc-cpp writes its own log lines to stdout too.
      const results = stdout.split('\n').filter(line => line.startsWith('result: '));
      expect(results).toEqual([
        'result: TypeError: Cannot set maxVideoBitrate when videoEncodingMode has been set to auto.',
      ]);
    },
    60_000,
  );
});

describe('Encoding bitrate limits', () => {
  // Random 8x8 gray blocks in every frame, so the encoder wants several Mbps without a cap. Pixel
  // noise also does, but the encoder then holds the cap by dropping most frames, and the measured
  // rate swings too far for a tight bound.
  function blockFrame(width: number, height: number) {
    const frame = generateI420Frame(width, height);
    const columns = width / 8;
    const shades = crypto.randomBytes(columns * (height / 8));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        frame.y.data[y * width + x] = shades[Math.floor(y / 8) * columns + Math.floor(x / 8)];
      }
    }
    return frame;
  }

  it('caps outbound video near a maxVideoBitrate of 500_000', async () => {
    const roomName = uniqueRoom();
    const videoTrack = createLocalVideoTrack('capped-cam');
    const conn = await connectToRoom('alice', roomName, {
      videoTracks: [videoTrack],
      encodingParameters: { maxVideoBitrate: 500_000 },
    });
    const frames = Array.from({ length: 8 }, () => blockFrame(640, 480));
    let next = 0;
    const pushInterval = setInterval(() => videoTrack.write(frames[next++ % frames.length]), 33);

    const sample = async () => {
      const reports = await conn.room.getStats();
      const bytes = reports
        .flatMap(report => report.localVideoTrackStats)
        .reduce((sum, stats) => sum + stats.bytesSent, 0);
      return { bytes, at: performance.now() };
    };

    try {
      // Bandwidth estimation starts near 300 kbps; give it time to climb past the cap.
      await sleep(10_000);
      const first = await sample();
      await sleep(10_000);
      const last = await sample();
      const bps = ((last.bytes - first.bytes) * 8 * 1000) / (last.at - first.at);
      const kbps = `${Math.round(bps / 1000)} kbps`;
      expect(bps, kbps).toBeGreaterThan(250_000);
      expect(bps, kbps).toBeLessThan(650_000);
    } finally {
      clearInterval(pushInterval);
      await conn.cleanup();
    }
  }, 45_000);

  // rtc-cpp writes its log to stdout, so these tests run the Room in a child process and read the
  // limits it logs. `body` runs with `sdk`, `room` and `sleep` in scope; `connectOptions` is a
  // JS object literal. Returns the child's stdout.
  async function runRoomInChild(logLevel: string, connectOptions: string, body: string) {
    const roomName = uniqueRoom();
    const script = `
      const sdk = require('./dist/index.cjs');
      const guard = setTimeout(() => {
        console.error('timed out with the process still held');
        process.exit(2);
      }, 40000).unref();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      (async () => {
        sdk.setLogLevel('${logLevel}');
        const room = await sdk.connect(process.env.TOKEN, {
          name: process.env.ROOM,
          ...${connectOptions},
        });
        ${body}
        room.dispose();
        clearTimeout(guard);
      })().catch(err => {
        console.error(err);
        process.exit(3);
      });
    `;
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const child = spawn(process.execPath, ['-e', script], {
      cwd: root,
      env: { ...process.env, TOKEN: await generateToken('alice', roomName), ROOM: roomName },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>(resolve => {
      const timer = setTimeout(() => child.kill(), 55_000);
      // 'close', not 'exit': it fires only after stdout has been read in full.
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    expect({ code, signal }, `child stderr (tail):\n${stderr.slice(-2000)}`).toEqual({
      code: 0,
      signal: null,
    });
    return stdout;
  }

  const PHASE = 'phase: setEncodingParameters';

  // Distinct values of the first capture group, so a limit logged once per encoding counts once.
  function logged(output: string, pattern: string): number[] {
    return [...new Set([...output.matchAll(new RegExp(pattern, 'g'))].map(m => Number(m[1])))];
  }

  it('applies send limits rounded up to whole kilobits per second', async () => {
    const stdout = await runRoomInChild(
      'debug',
      `{
        audioTracks: [sdk.createLocalAudioTrack('mic')],
        videoTracks: [sdk.createLocalVideoTrack('cam')],
        encodingParameters: { maxAudioBitrate: 16_001, maxVideoBitrate: 999 },
      }`,
      `await sleep(5000);
        console.log('${PHASE}');
        room.localParticipant.setEncodingParameters({ maxVideoBitrate: 500_001 });
        await sleep(5000);`,
    );
    const [atConnect, afterSet = ''] = stdout.split(PHASE);
    const applied = (output: string, kind: string) =>
      logged(output, `Applying ${kind} track max bitrate: (\\d+) bps`);
    expect({
      connectAudio: applied(atConnect, 'audio'),
      connectVideo: applied(atConnect, 'video'),
      setVideo: applied(afterSet, 'video'),
    }).toEqual({ connectAudio: [17_000], connectVideo: [1_000], setVideo: [501_000] });
  }, 60_000);

  it('removes the video limit when maxVideoBitrate is set to null', async () => {
    const stdout = await runRoomInChild(
      'debug',
      `{
        videoTracks: [sdk.createLocalVideoTrack('cam')],
        encodingParameters: { maxVideoBitrate: 500_000 },
      }`,
      `await sleep(5000);
        console.log('${PHASE}');
        room.localParticipant.setEncodingParameters({ maxVideoBitrate: null });
        await sleep(5000);`,
    );
    const [, afterSet = ''] = stdout.split(PHASE);
    expect({
      removed: afterSet.includes('Removing video track max bitrate limit'),
      applied: logged(afterSet, 'Applying video track max bitrate: (\\d+) bps'),
    }).toEqual({ removed: true, applied: [] });
  }, 60_000);

  // rtc-cpp logs the connect message, which carries the limit in bits per second, at level 'all'.
  it('sends maxSubscriptionBitrate rounded up to whole kilobits per second', async () => {
    const stdout = await runRoomInChild(
      'all',
      `{ bandwidthProfile: { video: { maxSubscriptionBitrate: 250_001 } } }`,
      `await sleep(3000);`,
    );
    expect(logged(stdout, 'max_subscription_bandwidth\\D{0,6}(\\d+)')).toEqual([251_000]);
  }, 60_000);
});

describe('Subscription to tracks published before joining', () => {
  // The observer rtc-cpp calls is installed on the signaling thread, because
  // subscription lands about a millisecond after the participant-connected
  // callback. Attaching it on the JS thread instead loses these events, and
  // loses them more often on later joins, so one join is not enough coverage.
  it('emits trackSubscribed on every rejoin, not just the first', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const rejoins = 3;
    const subscribedKinds: string[][] = [];

    try {
      for (let i = 0; i < rejoins; i++) {
        const joined = waitForJoin<RemoteTrack>(
          incumbent.room,
          'trackSubscribed',
          2,
          TIMEOUT.subscribe,
        );
        const peer = await connectToRoom('bob', roomName, {
          videoTracks: [createLocalVideoTrack(`video-${i}`)],
          audioTracks: [createLocalAudioTrack(`audio-${i}`)],
        });

        const tracks = await (await joined).events;
        subscribedKinds.push(tracks.map(track => track.kind).sort());

        const left = waitForEvent(incumbent.room, 'participantDisconnected', TIMEOUT.subscribe);
        await peer.cleanup();
        await left;
      }
    } finally {
      await incumbent.cleanup();
    }

    expect(subscribedKinds).toEqual(Array.from({ length: rejoins }, () => ['audio', 'video']));
  });

  it("passes the track's publication and participant to the Room's trackSubscribed", async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);

    try {
      const subscribed = waitForEvents<unknown>(
        incumbent.room,
        'trackSubscribed',
        1,
        TIMEOUT.subscribe,
      );
      const args: unknown[] = [];
      incumbent.room.once('trackSubscribed', (...received: unknown[]) => args.push(...received));

      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
      });
      await subscribed;

      const [track, publication, participant] = args as [
        RemoteVideoTrack,
        { trackSid: string; kind: string; isSubscribed: boolean },
        RemoteParticipant,
      ];
      expect(track.kind).toBe('video');
      expect(publication.kind).toBe('video');
      expect(publication.isSubscribed).toBe(true);
      expect(publication.trackSid).toBe(track.sid);
      expect(participant.identity).toBe('bob');

      await peer.cleanup();
    } finally {
      await incumbent.cleanup();
    }
  });

  // trackUnsubscribed for a disconnecting participant's tracks and the
  // participantDisconnected event that follows it are dispatched through two
  // independent native queues (the participant's and the Room's) with no
  // ordering guarantee between them. A participant that unpublishes and then
  // disconnects on every rejoin exercises that teardown path repeatedly.
  it('emits trackUnsubscribed for every remaining track on every rejoin', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const rejoins = 3;
    const unsubscribedKinds: string[][] = [];

    try {
      for (let i = 0; i < rejoins; i++) {
        const joined = waitForJoin<RemoteTrack>(
          incumbent.room,
          'trackSubscribed',
          2,
          TIMEOUT.subscribe,
        );
        const peer = await connectToRoom('bob', roomName, {
          videoTracks: [createLocalVideoTrack(`video-${i}`)],
          audioTracks: [createLocalAudioTrack(`audio-${i}`)],
        });
        const { participant: remotePeer, events: subscribed } = await joined;
        await subscribed;

        const unsubscribed = waitForEvents<RemoteTrack>(
          remotePeer,
          'trackUnsubscribed',
          2,
          TIMEOUT.subscribe,
        );
        await peer.cleanup();
        const tracks = await unsubscribed;
        unsubscribedKinds.push(tracks.map(track => track.kind).sort());
      }
    } finally {
      await incumbent.cleanup();
    }

    expect(unsubscribedKinds).toEqual(Array.from({ length: rejoins }, () => ['audio', 'video']));
  });

  // A participant already in the Room when we join is wrapped by
  // RoomWrap::GetRemoteParticipants, a different native code path than
  // onParticipantConnected. Both used to install their own observer on the
  // shared native participant, so whichever ran more recently silently took
  // over event delivery.
  it('emits trackUnsubscribed for a participant who was already in the Room when we joined', async () => {
    const roomName = uniqueRoom();
    const peer = await connectToRoom('bob', roomName, {
      videoTracks: [createLocalVideoTrack('video')],
      audioTracks: [createLocalAudioTrack('audio')],
    });

    const incumbent = await connectToRoom('alice', roomName);
    try {
      const [bob] = [...incumbent.room.participants.values()];
      // Disconnecting the peer before both tracks are subscribed leaves nothing
      // to unsubscribe.
      await waitForSubscribed(bob, 2, TIMEOUT.subscribe);
      const unsubscribed = waitForEvents<RemoteTrack>(
        bob,
        'trackUnsubscribed',
        2,
        TIMEOUT.subscribe,
      );

      await peer.cleanup();
      const tracks = await unsubscribed;
      expect(tracks.map(track => track.kind).sort()).toEqual(['audio', 'video']);
    } finally {
      await incumbent.cleanup();
    }
  });

  // Reading room.participants (or room.dominantSpeaker) builds a second native
  // wrap for a participant that already has one from onParticipantConnected.
  // That second wrap used to install its own observer, replacing the one the
  // first wrap's listeners depend on, so any later track event went nowhere.
  it('keeps delivering trackSubscribed after room.participants has been read', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);

    try {
      const joined = waitForJoin(incumbent.room, 'trackSubscribed', 1, TIMEOUT.subscribe);
      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
      });
      const { participant: bob, events: subscribed } = await joined;
      await subscribed;

      // A typical app reads this getter to build or refresh a participant list.
      const [sameParticipant] = [...incumbent.room.participants.values()];
      expect(sameParticipant).toBe(bob);

      const subscribedAfterRead = waitForEvent<RemoteTrack>(
        bob,
        'trackSubscribed',
        TIMEOUT.subscribe,
      );
      peer.room.localParticipant.publishTrack(createLocalAudioTrack('audio'));
      const track = await subscribedAfterRead;
      expect(track.kind).toBe('audio');

      await peer.cleanup();
    } finally {
      await incumbent.cleanup();
    }
  });

  // Every other test in this file uses at most one other remote participant.
  // Group Rooms support many; this confirms each is tracked independently.
  it('tracks trackSubscribed and trackUnsubscribed independently for several simultaneous participants', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const peerCount = 3;
    const perParticipant = new Map<string, { subs: number; unsubs: number }>();

    incumbent.room.on('participantConnected', p => {
      const record = { subs: 0, unsubs: 0 };
      perParticipant.set(p.sid, record);
      p.on('trackSubscribed', () => record.subs++);
      p.on('trackUnsubscribed', () => record.unsubs++);
    });

    try {
      const peers = await Promise.all(
        Array.from({ length: peerCount }, (_, i) =>
          connectToRoom(`peer-${i}`, roomName, {
            videoTracks: [createLocalVideoTrack(`video-${i}`)],
            audioTracks: [createLocalAudioTrack(`audio-${i}`)],
          }),
        ),
      );
      await sleep(TIMEOUT.negotiate);

      expect(perParticipant.size).toBe(peerCount);
      for (const record of perParticipant.values()) {
        expect(record.subs).toBe(2);
      }

      await Promise.all(peers.map(peer => peer.cleanup()));
      await sleep(TIMEOUT.negotiate);

      for (const record of perParticipant.values()) {
        expect(record.unsubs).toBe(2);
      }
    } finally {
      await incumbent.cleanup();
    }
  });

  it('reports the publication as subscribed with its track, and unsubscribed without one', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);

    try {
      const subscribed = waitForEvent<unknown>(
        incumbent.room,
        'trackSubscribed',
        TIMEOUT.subscribe,
      );
      const subscribeArgs: unknown[] = [];
      incumbent.room.once('trackSubscribed', (...args: unknown[]) => subscribeArgs.push(...args));

      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
      });
      await subscribed;

      const [, subscribedPub] = subscribeArgs as [RemoteTrack, RemoteTrackPublication];
      expect(subscribedPub.isSubscribed).toBe(true);
      expect(subscribedPub.track).toBeDefined();

      const unsubscribed = waitForEvent<unknown>(
        incumbent.room,
        'trackUnsubscribed',
        TIMEOUT.subscribe,
      );
      const unsubscribeArgs: unknown[] = [];
      incumbent.room.once('trackUnsubscribed', (...args: unknown[]) =>
        unsubscribeArgs.push(...args),
      );
      await peer.cleanup();
      await unsubscribed;

      const [lostTrack, unsubscribedPub] = unsubscribeArgs as [RemoteTrack, RemoteTrackPublication];
      // The track reaches the listener as the event's own first argument. The
      // publication reports isSubscribed false, so it must not also carry one.
      expect(lostTrack.kind).toBe('video');
      expect(unsubscribedPub.isSubscribed).toBe(false);
      expect(unsubscribedPub.track).toBeUndefined();
    } finally {
      await incumbent.cleanup();
    }
  });

  // The native layer sequences participantDisconnected behind a participant's
  // own events by putting work on that participant's queue. Nothing about that
  // mechanism may show up as an event an application can see.
  it('emits no internal events while a participant joins and leaves', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const emitted: string[] = [];
    const roomEmit = incumbent.room.emit.bind(incumbent.room);
    incumbent.room.emit = ((event: string, ...args: unknown[]) => {
      emitted.push(event);
      return roomEmit(event, ...args);
    }) as typeof incumbent.room.emit;

    try {
      const joined = waitForJoin(incumbent.room, 'trackSubscribed', 1, TIMEOUT.subscribe);
      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
      });
      const { participant: bob, events: subscribed } = await joined;

      const participantEmit = bob.emit.bind(bob);
      bob.emit = ((event: string, ...args: unknown[]) => {
        emitted.push(event);
        return participantEmit(event, ...args);
      }) as typeof bob.emit;

      await subscribed;
      const left = waitForEvent(incumbent.room, 'participantDisconnected', TIMEOUT.subscribe);
      await peer.cleanup();
      await left;

      expect(emitted).toContain('participantDisconnected');
      expect(emitted.filter(event => event.startsWith('__'))).toEqual([]);
    } finally {
      await incumbent.cleanup();
    }
  });

  // participantDisconnected must report the same RemoteParticipant object the
  // application already has, so a listener registered on it still fires and
  // the SDK disposes the instance the application is holding. A
  // room.participants read in the disconnect window used to drop the cached
  // instance, and a second one was built for the event.
  it('reports the same RemoteParticipant instance on disconnect as on connect', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const poll = setInterval(() => void [...incumbent.room.participants.values()], 5);

    try {
      const joined = waitForJoin(incumbent.room, 'trackSubscribed', 1, TIMEOUT.subscribe);
      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
      });
      const { participant: bob, events: subscribed } = await joined;
      await subscribed;

      const left = waitForEvent<RemoteParticipant>(
        incumbent.room,
        'participantDisconnected',
        TIMEOUT.subscribe,
      );
      await peer.cleanup();
      const departed = await left;

      expect(departed).toBe(bob);
    } finally {
      clearInterval(poll);
      await incumbent.cleanup();
    }
  });

  // A participant is removed from the Room before the disconnect event
  // reaches JS. Reading room.participants in that window drops the last
  // reference to the wrapper carrying the event, so the read must not be able
  // to take the event with it.
  it('still emits participantDisconnected while room.participants is polled', async () => {
    const roomName = uniqueRoom();
    const incumbent = await connectToRoom('alice', roomName);
    const order: string[] = [];
    let poll: NodeJS.Timeout | undefined;

    try {
      // Counted on the Room, and attached before the peer connects: waiting for
      // the participant first and only then listening would race the
      // subscriptions already queued for it. This also keeps no reference to
      // the participant, so nothing here holds the wrapper, or the queue it
      // owns, alive through the disconnect.
      const subscribed = waitForEvents<RemoteTrack>(
        incumbent.room,
        'trackSubscribed',
        2,
        TIMEOUT.subscribe,
      );
      const peer = await connectToRoom('bob', roomName, {
        videoTracks: [createLocalVideoTrack('video')],
        audioTracks: [createLocalAudioTrack('audio')],
      });
      await subscribed;

      incumbent.room.on('trackUnsubscribed', () => order.push('trackUnsubscribed'));
      const left = waitForEvent(incumbent.room, 'participantDisconnected', TIMEOUT.subscribe);
      incumbent.room.once('participantDisconnected', () => order.push('participantDisconnected'));

      // Poll only across the teardown. The read prunes both the JS and native
      // caches, and a collection has to follow for the queued event to be
      // lost, so ask for one where the runtime allows it (node --expose-gc).
      poll = setInterval(() => {
        void [...incumbent.room.participants.values()];
        (globalThis as { gc?: () => void }).gc?.();
      }, 5);

      await peer.cleanup();
      await left;

      expect(order).toEqual(['trackUnsubscribed', 'trackUnsubscribed', 'participantDisconnected']);
      expect(incumbent.room.participants.size).toBe(0);
    } finally {
      clearInterval(poll);
      await incumbent.cleanup();
    }
  });

  // Two Rooms in one process subscribed to the same publication hold separate
  // native tracks that report the same Track SID. Each needs its own message
  // delivery; neither may take over or cut off the other.
  it('delivers data track messages to two Rooms subscribed to the same publication', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('chat');
    // Subscribers first, so each sees the publisher connect.
    const subscribers = await Promise.all([
      connectToRoom('bob', roomName),
      connectToRoom('carol', roomName),
    ]);
    // Each subscriber also sees the other one connect, so wait for the
    // publisher specifically. Its trackSubscribed listener is attached inside
    // the participantConnected handler, before the subscription can complete.
    const subscribedTracks = subscribers.map(
      subscriber =>
        new Promise<RemoteDataTrack>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Timeout waiting for the publisher to connect')),
            TIMEOUT.subscribe,
          );
          subscriber.room.on('participantConnected', (participant: RemoteParticipant) => {
            if (participant.identity !== 'alice') return;
            clearTimeout(timer);
            resolve(
              waitForEvent<RemoteDataTrack>(participant, 'trackSubscribed', TIMEOUT.subscribe),
            );
          });
        }),
    );
    // A failed publisher connect would otherwise leave these timers to reject unhandled.
    subscribedTracks.forEach(subscribed => subscribed.catch(() => {}));
    const publisher = await connectToRoom('alice', roomName, { dataTracks: [dataTrack] });

    try {
      const tracks = await Promise.all(subscribedTracks);
      await sleep(TIMEOUT.negotiate);

      const received = tracks.map(track => {
        const messages: unknown[] = [];
        track.on('message', (data: string | Buffer) => messages.push(data));
        return messages;
      });

      dataTrack.send('to both rooms');
      await sleep(TIMEOUT.negotiate);

      for (const messages of received) {
        expect(messages).toEqual(['to both rooms']);
      }

      // Tearing one Room down must not take the other's delivery with it.
      // Sharing a single observer between the two native tracks looks correct
      // until this point, because both wraps then receive the one Room's
      // messages.
      await subscribers[0].cleanup();
      tracks[0].removeAllListeners('message');
      dataTrack.send('to the remaining room');
      await sleep(TIMEOUT.negotiate);

      expect(received[1]).toEqual(['to both rooms', 'to the remaining room']);
      tracks[1].removeAllListeners('message');
    } finally {
      await Promise.all([publisher.cleanup(), ...subscribers.map(s => s.cleanup())]);
    }
  });

  // The documented contract for trackUnsubscribed is that the track's message
  // callback does not fire again. Messages travel on the track's own queue and
  // the unsubscribe on the participant's, so one already in flight has to be
  // dropped rather than delivered late.
  it('delivers no data track messages after trackUnsubscribed', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('chat');
    // Subscriber first, so it sees the publisher connect.
    const subscriber = await connectToRoom('bob', roomName);
    const joined = waitForJoin<RemoteDataTrack>(
      subscriber.room,
      'trackSubscribed',
      1,
      TIMEOUT.subscribe,
    );
    const publisher = await connectToRoom('alice', roomName, { dataTracks: [dataTrack] });

    try {
      const { participant: alice, events: subscribed } = await joined;
      const [track] = await subscribed;
      await sleep(TIMEOUT.negotiate);

      let unsubscribed = false;
      const afterUnsubscribe: unknown[] = [];
      track.on('message', (data: string | Buffer) => {
        if (unsubscribed) afterUnsubscribe.push(data);
      });
      alice.once('trackUnsubscribed', () => {
        unsubscribed = true;
      });

      // Keep sending right through the unpublish so a message is in flight
      // when the unsubscribe lands.
      const sender = setInterval(() => {
        try {
          dataTrack.send('mid-teardown');
        } catch {
          // The track stops accepting sends once unpublished.
        }
      }, 5);
      const gone = waitForEvent(alice, 'trackUnsubscribed', TIMEOUT.subscribe);
      publisher.room.localParticipant.unpublishTrack(dataTrack);
      await gone;
      clearInterval(sender);
      await sleep(TIMEOUT.negotiate);

      expect(afterUnsubscribe).toEqual([]);
      track.removeAllListeners('message');
    } finally {
      await Promise.all([publisher.cleanup(), subscriber.cleanup()]);
    }
  });

  // FRAME_CONTRACT.md documents send()'s promise as always settling. The
  // failure this guards against is a send still in flight when the Room goes
  // away: nothing else settles it, so the promise would hang forever.
  it('settles every send() promise when the Room is torn down under it', async () => {
    const roomName = uniqueRoom();
    const dataTrack = createLocalDataTrack('chat');
    const subscriber = await connectToRoom('bob', roomName);
    const joined = waitForJoin(subscriber.room, 'trackSubscribed', 1, TIMEOUT.subscribe);
    const publisher = await connectToRoom('alice', roomName, { dataTracks: [dataTrack] });

    try {
      await (
        await joined
      ).events;
      await sleep(TIMEOUT.negotiate);

      // Fire a batch and disconnect immediately, without awaiting any of them.
      const sends = Array.from({ length: 20 }, (_, i) => dataTrack.send(`teardown-${i}`));
      publisher.room.disconnect();

      const settled = await Promise.race([
        Promise.all(sends),
        sleep(TIMEOUT.negotiate * 2).then(() => null),
      ]);

      expect(settled).not.toBeNull();
      for (const result of settled as Array<{ ok: boolean; messageId: number }>) {
        expect(typeof result.ok).toBe('boolean');
        expect(typeof result.messageId).toBe('number');
      }
    } finally {
      await Promise.all([publisher.cleanup(), subscriber.cleanup()]);
    }
  });
});

describe('Process exit', () => {
  // Runs in a child process because the property under test is that the
  // process ends on its own, which vitest's own worker would mask. Requires
  // `npm run build:ts` and a built addon.
  it('exits once a Room with a remote participant is disposed', async () => {
    const roomName = uniqueRoom();
    const bobVideo = createLocalVideoTrack('bob-camera');
    const bobAudio = createLocalAudioTrack('bob-mic');
    const bobData = createLocalDataTrack('bob-chat');
    const bob = await connectToRoom('bob', roomName, {
      videoTracks: [bobVideo],
      audioTracks: [bobAudio],
      dataTracks: [bobData],
    });
    const intervals = [
      setInterval(() => bobVideo.write(generateI420Frame(320, 240)), 33),
      setInterval(() => bobAudio.write({ pcm: generateAudioSamples(480), frames: 480 }), 10),
      setInterval(() => void bobData.send('ping'), 200),
    ];

    // Alice receives on every kind of track, then awaits a send of her own, so
    // each of those paths has been used before dispose(). The only timer is an
    // unref'd guard, cleared before dispose(), so only the SDK can hold the
    // process open.
    const script = `
      const sdk = require('./dist/index.cjs');
      let stage = 'connect';
      const guard = setTimeout(() => {
        console.error('timed out at ' + stage);
        process.exit(2);
      }, 30000).unref();
      (async () => {
        const aliceData = sdk.createLocalDataTrack('alice-chat');
        const room = await sdk.connect(process.env.TOKEN, {
          name: process.env.ROOM,
          dataTracks: [aliceData],
        });

        stage = 'subscribe';
        const tracks = await new Promise(resolve => {
          const check = () => {
            for (const p of room.participants.values()) {
              const subscribed = [...p.tracks.values()].filter(t => t.isSubscribed && t.track);
              if (subscribed.length >= 3) resolve(subscribed.map(t => t.track));
            }
          };
          room.on('trackSubscribed', check);
          check();
        });

        stage = 'receive';
        await Promise.all(
          tracks.map(track => new Promise(resolve => {
            if (track.kind === 'data') {
              track.on('message', resolve);
            } else {
              (async () => { for await (const frame of track.frames()) resolve(frame); })();
            }
          })),
        );

        stage = 'send';
        await aliceData.send('hello');

        clearTimeout(guard);
        room.dispose();
        console.log('disposed');
      })().catch(err => {
        console.error(err);
        process.exit(3);
      });
    `;

    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const child = spawn(process.execPath, ['-e', script], {
      cwd: root,
      env: { ...process.env, TOKEN: await generateToken('alice', roomName), ROOM: roomName },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));

    try {
      // 'close', not 'exit': it fires only after stdout has been read in full.
      const { code, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>(resolve => {
        const timer = setTimeout(() => child.kill(), 45_000);
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

      // A kill after the deadline sets `signal`: the process was still running.
      expect(signal).toBeNull();
      expect(code).toBe(0);
      expect(stdout).toContain('disposed');
    } catch (err) {
      throw new Error(`${(err as Error).message}\nchild stderr (tail):\n${stderr.slice(-2000)}`, {
        cause: err,
      });
    } finally {
      intervals.forEach(clearInterval);
      await bob.cleanup();
    }
  }, 90_000);

  /**
   * Runs `body` in a child process with `sdk`, `room` (connected, `track`
   * published) and `track` in scope. `body` prints what the test asserts on;
   * the child must then exit on its own.
   */
  async function runDataTrackScript(body: string): Promise<string> {
    const roomName = uniqueRoom();
    const script = `
      const sdk = require('./dist/index.cjs');
      const guard = setTimeout(() => {
        console.error('timed out with the process still held');
        process.exit(2);
      }, 30000).unref();
      (async () => {
        const track = sdk.createLocalDataTrack('chat');
        const room = await sdk.connect(process.env.TOKEN, { name: process.env.ROOM });
        const published = new Promise(resolve =>
          room.localParticipant.once('trackPublished', resolve));
        room.localParticipant.publishTrack(track);
        await published;
        ${body}
        clearTimeout(guard);
      })().catch(err => {
        console.error(err);
        process.exit(3);
      });
    `;
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const child = spawn(process.execPath, ['-e', script], {
      cwd: root,
      env: { ...process.env, TOKEN: await generateToken('alice', roomName), ROOM: roomName },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>(resolve => {
      const timer = setTimeout(() => child.kill(), 45_000);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    if (signal !== null || code !== 0) {
      throw new Error(
        `child did not exit cleanly (code ${code}, signal ${signal})\n` +
          `stdout:\n${stdout}\nchild stderr (tail):\n${stderr.slice(-2000)}`,
      );
    }
    return stdout.trim();
  }

  it('exits after a send() pending at room.dispose() settles with ok: false', async () => {
    const out = await runDataTrackScript(`
      const pending = track.send('hello');
      room.dispose();
      const result = await pending;
      console.log('ok=' + result.ok);
    `);
    expect(out).toBe('ok=false');
  }, 90_000);

  // A send already issued is still reported by the engine after unpublish, so
  // only its settling is asserted. A send made after unpublish has no Room.
  it('settles sends made before and after unpublishTrack(), then exits', async () => {
    const out = await runDataTrackScript(`
      const before = track.send('before');
      room.localParticipant.unpublishTrack(track);
      const after = track.send('after');
      before.then(result => console.log('before=' + result.ok));
      after.then(result => console.log('after=' + result.ok));
      await Promise.all([before, after]);
      room.dispose();
    `);
    expect(out.split('\n').sort()).toEqual(['after=false', expect.stringMatching(/^before=/)]);
  }, 90_000);

  // The engine may report the earlier send before disconnected, so only its
  // settling is asserted. Both must settle before dispose().
  it('settles sends made before and after the Room disconnects, without dispose()', async () => {
    const out = await runDataTrackScript(`
      const before = track.send('before');
      const disconnected = new Promise(resolve => room.once('disconnected', resolve));
      room.disconnect();
      await disconnected;
      const after = track.send('after');
      before.then(result => console.log('before=' + result.ok));
      after.then(result => console.log('after=' + result.ok));
      await Promise.all([before, after]);
      room.dispose();
    `);
    expect(out.split('\n').sort()).toEqual(['after=false', expect.stringMatching(/^before=/)]);
  }, 90_000);
});

describe('Native logging at level all', () => {
  /** How many times `needle` occurs in `haystack`. */
  function count(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  // In a child process because the native SDK writes its log to stdout, where
  // only a parent can capture it. Failures report counts, never the captured
  // text.
  it('never prints the access token, TURN credentials or data-track payloads', async () => {
    const roomName = uniqueRoom();
    const tokenA = await generateToken('alice', roomName);
    const tokenB = await generateToken('bob', roomName);
    const marker = `payload-${crypto.randomUUID()}`;
    const script = `
      const sdk = require('./dist/index.cjs');
      sdk.setLogLevel('all');
      const guard = setTimeout(() => {
        console.error('timed out');
        process.exit(2);
      }, 40000);
      (async () => {
        const a = await sdk.connect(process.env.TOKEN_A, { name: process.env.ROOM });
        const b = await sdk.connect(process.env.TOKEN_B, { name: process.env.ROOM });
        const alice = b.participants.size > 0
          ? [...b.participants.values()][0]
          : await new Promise(resolve => b.once('participantConnected', resolve));
        const subscribed = new Promise((resolve, reject) => {
          alice.once('trackSubscribed', resolve);
          alice.once('trackSubscriptionFailed', reject);
        });
        const track = sdk.createLocalDataTrack('chat');
        a.localParticipant.publishTrack(track);
        const remote = await subscribed;
        const received = new Promise(resolve => {
          let n = 0;
          remote.on('message', () => { if (++n === 2) resolve(); });
        });
        track.send(process.env.MARKER);
        track.send(Buffer.from(process.env.MARKER, 'utf8'));
        await received;
        console.error('received');
        a.dispose();
        b.dispose();
        clearTimeout(guard);
      })().catch(err => {
        console.error(err && err.name, err && err.code);
        process.exit(3);
      });
    `;
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const child = spawn(process.execPath, ['-e', script], {
      cwd: root,
      env: {
        ...process.env,
        TOKEN_A: tokenA,
        TOKEN_B: tokenB,
        ROOM: roomName,
        MARKER: marker,
      },
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const code = await new Promise<number | null>(resolve => {
      const timer = setTimeout(() => child.kill(), 60_000);
      // 'close', not 'exit': it fires only after stdout has been read in full.
      child.on('close', exitCode => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    const out = Buffer.concat(chunks).toString('utf8') + stderr;

    expect(code, `child exited with ${code}; stderr ${stderr.length} bytes`).toBe(0);
    expect(stderr.includes('received'), 'child received both messages').toBe(true);
    // The output is the native log, not an empty capture.
    expect(out.includes(roomName), 'room name in the log').toBe(true);
    for (const [name, secret] of Object.entries({
      'token A': tokenA,
      'token B': tokenB,
      'token A signature': tokenA.split('.')[2],
      'token B signature': tokenB.split('.')[2],
      payload: marker,
      'payload as hex': Buffer.from(marker).toString('hex'),
      'payload as base64': Buffer.from(marker).toString('base64'),
    })) {
      expect(count(out, secret), `${name} occurrences in the log`).toBe(0);
    }
    // The test can't know the TURN credentials, so it checks every value under
    // the key, plain or escaped.
    const credentials = [...out.matchAll(/\\?"credential\\?"\s*:\s*\\?"([^"\\]*)/g)].map(m => m[1]);
    expect(credentials.length, 'TURN credentials logged').toBeGreaterThan(0);
    // A key the pattern above can't parse would otherwise go unchecked.
    expect(credentials.length, 'credential keys the pattern parsed').toBe(
      count(out, 'credential"') + count(out, 'credential\\"'),
    );
    expect(
      credentials.filter(value => value !== '<redacted>').length,
      'TURN credentials not redacted',
    ).toBe(0);
  }, 90_000);
});
