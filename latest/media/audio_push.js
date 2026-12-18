/**
 * Pushable Audio Example - sends a sine wave tone to a room
 *
 * Usage: node examples/audio_push.js [room-name] [identity]
 *
 * Twilio Video disconnects the earlier Participant when two connect with the
 * same identity, so pass a distinct identity when running several examples
 * against one room.
 */

const { connect, createLocalAudioTrack } = require('./helpers/sdk');
const { generateToken } = require('./helpers/token');
const { createPacedWriter } = require('./helpers/paced-audio-writer');
const { waitForAudioSending } = require('./helpers/wait-for-audio-sending');

const ROOM_NAME = process.argv[2] || 'cpp-room';
const IDENTITY = process.argv[3] || 'audio-push';

const SAMPLE_RATE = 48000;
const FRAME_DURATION_MS = 10;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 480
const TONE_HZ = 440;
const AMPLITUDE = 3000;

function generateSineFrame(frameIndex) {
  const buf = Buffer.alloc(SAMPLES_PER_FRAME * 2); // 2 bytes per int16
  const startSample = frameIndex * SAMPLES_PER_FRAME;

  for (let i = 0; i < SAMPLES_PER_FRAME; i++) {
    const t = (startSample + i) / SAMPLE_RATE;
    const sample = Math.round(AMPLITUDE * Math.sin(2 * Math.PI * TONE_HZ * t));
    buf.writeInt16LE(sample, i * 2);
  }

  return buf;
}

async function main() {
  console.log('Connecting to room:', ROOM_NAME);

  const audioTrack = createLocalAudioTrack('pushable-audio');
  console.log('Created audio track:', audioTrack.name);

  const room = await connect(generateToken(IDENTITY, ROOM_NAME), {
    name: ROOM_NAME,
    audioTracks: [audioTrack],
  });

  console.log('Connected! Room:', room.name, 'SID:', room.sid);
  let pusher = null;

  room.on('disconnected', (_room, error) => {
    pusher?.stop();
    console.log('Disconnected', error ? error.message : '');
    room.dispose();
    process.exit(0);
  });

  // Subscribe to remote audio via participant events
  function handleParticipant(participant) {
    console.log('Participant connected:', participant.identity);
    let remoteFrames = 0;
    participant.on('trackSubscribed', async track => {
      if (track.kind !== 'audio') return;
      console.log('Subscribed to remote audio from', participant.identity);

      // Report loss rather than letting it pass unnoticed.
      track.on('frameDropped', (count, sinceLastUs) => {
        console.warn(`Dropped ${count} audio frames in the last ${sinceLastUs}us`);
      });

      for await (const frame of track.frames()) {
        remoteFrames++;
        if (remoteFrames % 100 === 0) {
          const stats = track.getStats();
          console.log(
            `Remote audio: ${remoteFrames} frames, ${frame.sampleRate}Hz ${frame.channels}ch ` +
              `${frame.frames} samples, dropped=${stats.framesDropped} depth=${stats.queueDepth}`,
          );
        }
      }
    });
  }

  room.participants.forEach(handleParticipant);
  room.on('participantConnected', handleParticipant);

  setInterval(() => {
    console.log('[tick] state:', room.state);
  }, 5000);

  process.on('SIGINT', () => {
    pusher?.stop();
    room.disconnect();
    setTimeout(() => process.exit(0), 1000);
  });

  // Wait for sending to start, so the tone plays from its first sample. Attach
  // the listeners above first: trackSubscribed is not replayed to a late listener.
  await waitForAudioSending(room);
  pusher = startPushingAudio(audioTrack);
}

// Generate the tone into a drift-compensated paced writer, which drains it to
// the track at exactly 48 kHz. The writer handles playout timing; this loop
// only has to keep the queue topped up ahead of it. (Writing frames directly on
// a setInterval instead drifts and clicks — see helpers/paced-audio-writer.js.)
function startPushingAudio(audioTrack) {
  const writer = createPacedWriter(audioTrack);
  writer.start();

  let frameIndex = 0;
  const TARGET_QUEUED_BYTES = 6 * SAMPLES_PER_FRAME * 2; // keep ~60 ms queued ahead

  const filler = setInterval(() => {
    while (writer.pendingBytes() < TARGET_QUEUED_BYTES) {
      writer.enqueue(generateSineFrame(frameIndex));
      frameIndex++;
      if (frameIndex % 100 === 0) console.log('Generated', frameIndex, 'audio frames');
    }
  }, FRAME_DURATION_MS);

  return {
    stop() {
      clearInterval(filler);
      writer.stop();
    },
  };
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
