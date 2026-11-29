import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { escapeClosePlan, modelMatchesFilter, nextFocusIndex, POPOVERS } from '../ui/lib/popovers.js';

/**
 * Guards the popover keyboard/screen-reader contract: every popover surface in the
 * registry must exist in the markup, start hidden, and carry a trigger whose
 * aria-expanded state can honestly track it — and Escape must close what is open and
 * put focus back on the trigger.
 */
async function readIndexHtml() {
  return fs.readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
}

/** The full opening tag of one element id in index.html. */
function elementTag(html, id) {
  const match = html.match(new RegExp(`<([a-z-]+)[^>]*id="${id}"[^>]*>`));
  assert.ok(match, `ui/index.html has no element with id="${id}"`);
  return match[0];
}

test('every popover surface and its trigger exist with honest ARIA state', async () => {
  const html = await readIndexHtml();
  assert.ok(POPOVERS.length > 0, 'the popover registry is empty');
  for (const entry of POPOVERS) {
    const popoverTag = elementTag(html, entry.popover);
    assert.match(popoverTag, /class="[^"]*\bhidden\b/, `#${entry.popover} should start hidden`);
    assert.match(popoverTag, /role="dialog"/, `#${entry.popover} should be a dialog for screen readers`);
    const triggerTag = elementTag(html, entry.trigger);
    assert.match(triggerTag, /aria-haspopup=/, `#${entry.trigger} should announce its popover`);
    assert.match(triggerTag, /aria-expanded="false"/, `#${entry.trigger} should start collapsed`);
  }
});

test('Escape with nothing open closes nothing and moves no focus', () => {
  assert.deepEqual(escapeClosePlan([]), { close: [], focusTrigger: null });
  assert.deepEqual(escapeClosePlan(['not-a-popover']), { close: [], focusTrigger: null });
});

test('Escape closes the open popover and returns focus to its trigger', () => {
  assert.deepEqual(escapeClosePlan(['theme-popover']), {
    close: ['theme-popover'],
    focusTrigger: 'theme-toggle-btn',
  });
  assert.deepEqual(escapeClosePlan(['model-popover']), {
    close: ['model-popover'],
    focusTrigger: 'model-picker-btn',
  });
  assert.deepEqual(escapeClosePlan(['verify-history-popover']), {
    close: ['verify-history-popover'],
    focusTrigger: 'verify-history-btn',
  });
});

test('Escape closes every open popover and focuses the first trigger in registry order', () => {
  const plan = escapeClosePlan(['verify-history-popover', 'theme-popover']);
  assert.deepEqual(plan.close, ['theme-popover', 'verify-history-popover']);
  assert.equal(plan.focusTrigger, 'theme-toggle-btn');
});

test('arrow keys move through popover items and wrap around', () => {
  assert.equal(nextFocusIndex(0, 3, 'ArrowDown'), 1);
  assert.equal(nextFocusIndex(2, 3, 'ArrowDown'), 0, 'Down wraps past the last item');
  assert.equal(nextFocusIndex(1, 3, 'ArrowUp'), 0);
  assert.equal(nextFocusIndex(0, 3, 'ArrowUp'), 2, 'Up wraps past the first item');
});

test('arrow keys land on an edge item when nothing is focused yet', () => {
  assert.equal(nextFocusIndex(-1, 3, 'ArrowDown'), 0);
  assert.equal(nextFocusIndex(-1, 3, 'ArrowUp'), 2);
});

test('arrow navigation leaves the index alone for empty menus and unknown keys', () => {
  assert.equal(nextFocusIndex(1, 0, 'ArrowDown'), 1);
  assert.equal(nextFocusIndex(1, 3, 'Enter'), 1);
});

test('model filter keeps every row for a blank query and matches by name', () => {
  assert.equal(modelMatchesFilter('qwen3.5:9b', ''), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', '   '), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', 'QWEN'), true, 'match is case-insensitive');
  assert.equal(modelMatchesFilter('qwen3.5:9b', '3.5'), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', 'llama'), false);
});
