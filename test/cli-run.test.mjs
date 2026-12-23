import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNotificationScript } from '../backend/cli-run.mjs';

/** Read the two string literals back the way AppleScript does; null when the script has any other shape. */
function readLiterals(script) {
  const literal = '"((?:[^"\\\\]|\\\\["\\\\])*)"';
  const match = new RegExp(`^display notification ${literal} with title ${literal}$`).exec(script);
  return match && match.slice(1).map((text) => text.replace(/\\(["\\])/g, '$1'));
}

test('a scheduled-run notification shows backslashes and quotes as plain text', () => {
  for (const message of ['Saved to C:\\Users', 'the ratio is \\frac{1}{2}', 'She said "done"', 'ends with \\', 'mixed \\" text']) {
    assert.deepEqual(readLiterals(buildNotificationScript('LocalGravity: Nightly', message)), [message, 'LocalGravity: Nightly']);
    assert.deepEqual(readLiterals(buildNotificationScript(message, 'ok')), ['ok', message]);
  }
});

test('shortening a long notification never cuts an escaped character in half', () => {
  for (const pad of [178, 179, 180]) {
    const [message] = readLiterals(buildNotificationScript('t', `${'a'.repeat(pad)}\\\\""tail`)) || [];
    assert.equal(message?.length, 180);
  }
  const [oneLine] = readLiterals(buildNotificationScript('t', 'first\n  second'));
  assert.equal(oneLine, 'first second');
});
