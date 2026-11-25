import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Shaped like a Twilio Access Token, but signed by nobody.
const TOKEN_1 =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImN0eSI6InR3aWxpby1mcGE7dj0xIn0' +
  '.eyJqdGkiOiJTSzAwMDAtMSIsImdyYW50cyI6eyJpZGVudGl0eSI6ImFsaWNlIn19' +
  '.c2lnbmF0dXJlLW9uZQ_-Zx9';
const TOKEN_2 =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImN0eSI6InR3aWxpby1mcGE7dj0xIn0' +
  '.eyJqdGkiOiJTSzAwMDAtMiIsImdyYW50cyI6eyJpZGVudGl0eSI6ImJvYiJ9fQ' +
  '.c2lnbmF0dXJlLXR3bw-_Qk3';
// A fake TURN credential. Base64, so it includes + / = like real ones.
const TURN_CREDENTIAL = 'dHVybi1jcmVkZW50aWFs+/Lx9Q==';

/**
 * Logs each message at level `all` in a child process and returns its
 * stdout, where the native logger writes.
 */
function logThroughSdk(messages: string[]): string {
  const script = `
    const addon = require(process.env.ADDON);
    addon.setLogLevel('all');
    for (const m of JSON.parse(process.env.MESSAGES)) addon.logLine(m);
  `;
  return execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      ADDON: path.join(ROOT, 'build', 'Release', 'twilio_video_sdk_node.node'),
      MESSAGES: JSON.stringify(messages),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
}

/** How many times `needle` occurs in `haystack`. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('native log redaction', () => {
  it('replaces an access token inside a logged message with <redacted>', () => {
    const out = logThroughSdk([`{"body":{"edge":"roaming","token":"${TOKEN_1}"}}`]);

    expect(out).toContain('{"body":{"edge":"roaming","token":"<redacted>"}}');
    expect(count(out, 'c2lnbmF0dXJlLW9uZQ_-Zx9')).toBe(0);
  });

  it('redacts every token in a message, including at its start and end', () => {
    const out = logThroughSdk([`${TOKEN_1} then ${TOKEN_2}`]);

    expect(out).toContain('<redacted> then <redacted>');
    expect(count(out, 'c2lnbmF0dXJlLW9uZQ_-Zx9')).toBe(0);
    expect(count(out, 'c2lnbmF0dXJlLXR3bw-_Qk3')).toBe(0);
  });

  it('replaces a TURN credential in an ICE servers message with <redacted>', () => {
    const out = logThroughSdk([
      `{"ice_servers":[{"urls":"turn:turn.example.com:3478","username":"1764000000:PA0123","credential":"${TURN_CREDENTIAL}"}]}`,
    ]);

    expect(out).toContain(
      '{"ice_servers":[{"urls":"turn:turn.example.com:3478","username":"1764000000:PA0123","credential":"<redacted>"}]}',
    );
    expect(count(out, TURN_CREDENTIAL)).toBe(0);
  });

  it('redacts the TURN credential of every ICE server in a message', () => {
    const second = 'c2Vjb25kLXR1cm4tY3JlZA+/=';
    const out = logThroughSdk([
      `[{"urls":"turn:a","credential":"${TURN_CREDENTIAL}"},{"urls":"turn:b","credential":"${second}"}]`,
    ]);

    expect(out).toContain(
      '[{"urls":"turn:a","credential":"<redacted>"},{"urls":"turn:b","credential":"<redacted>"}]',
    );
  });

  it('replaces a TURN credential in JSON nested as an escaped string', () => {
    const out = logThroughSdk([
      `{"body":"{\\"credential\\": \\"${TURN_CREDENTIAL}\\",\\"urls\\":\\"turn:a\\"}"}`,
    ]);

    expect(out).toContain(
      '{"body":"{\\"credential\\": \\"<redacted>\\",\\"urls\\":\\"turn:a\\"}"}',
    );
    expect(count(out, TURN_CREDENTIAL)).toBe(0);
  });

  it('leaves a message without a token unchanged', () => {
    const message = 'room=RM0123 sdk=7.2.4 eyJ-not.a-token eyJabc.def version 1.2.3.4';
    const out = logThroughSdk([message]);

    expect(out).toContain(message);
  });
});
