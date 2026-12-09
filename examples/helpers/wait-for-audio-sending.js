// Audio written to a LocalAudioTrack before the track starts sending is
// discarded, and no event marks the start (FRAME_CONTRACT.md, "Losses after
// write() returns true"). The track sends packets even when nothing is
// written, so its packetsSent first rising marks the start.

const POLL_MS = 100;
const TIMEOUT_MS = 10000;

/**
 * Resolves once a local audio track in `room` has sent a packet. Call it right
 * after connect() resolves, before writing audio.
 *
 * @param {import('../../dist/index.cjs').Room} room
 */
async function waitForAudioSending(room) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const reports = await room.getStats();
    if (reports.some(report => report.localAudioTrackStats.some(s => s.packetsSent > 0))) return;
    if (Date.now() >= deadline) {
      throw new Error(`Audio track sent no packets within ${TIMEOUT_MS} ms`);
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

module.exports = { waitForAudioSending };
