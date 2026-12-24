import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { enterPickOffset, escapeClosePlan, modelMatchesFilter, nextFocusIndex, POPOVERS } from '../ui/lib/popovers.js';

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

test('Home and End jump straight to the first and last popover item', () => {
  assert.equal(nextFocusIndex(2, 5, 'Home'), 0);
  assert.equal(nextFocusIndex(0, 5, 'End'), 4);
  assert.equal(nextFocusIndex(-1, 5, 'Home'), 0, 'Home lands on the first item when nothing is focused');
  assert.equal(nextFocusIndex(-1, 5, 'End'), 4, 'End lands on the last item when nothing is focused');
  assert.equal(nextFocusIndex(1, 0, 'Home'), 1, 'an empty menu leaves the index alone');
  assert.equal(nextFocusIndex(1, 0, 'End'), 1, 'an empty menu leaves the index alone');
});

test('Enter with a blank filter confirms the selected row, never a different one', () => {
  assert.equal(enterPickOffset(3, 1, ''), 1);
  assert.equal(enterPickOffset(3, 1, '   '), 1, 'whitespace-only queries count as blank');
});

test('Enter after typing picks the top match', () => {
  assert.equal(enterPickOffset(3, 1, 'qwen'), 0);
  assert.equal(enterPickOffset(3, -1, 'qwen'), 0);
});

test('Enter with no visible row picks nothing', () => {
  assert.equal(enterPickOffset(0, 0, ''), -1);
  assert.equal(enterPickOffset(0, -1, 'qwen'), -1);
});

test('Enter with a blank filter and no selected row falls back to the top row', () => {
  assert.equal(enterPickOffset(3, -1, ''), 0);
  assert.equal(enterPickOffset(3, 99, ''), 0, 'an out-of-range selection cannot hijack the pick');
});

test('model filter keeps every row for a blank query and matches by name', () => {
  assert.equal(modelMatchesFilter('qwen3.5:9b', ''), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', '   '), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', 'QWEN'), true, 'match is case-insensitive');
  assert.equal(modelMatchesFilter('qwen3.5:9b', '3.5'), true);
  assert.equal(modelMatchesFilter('qwen3.5:9b', 'llama'), false);
});

test('the model popover renders its keyboard legend and the legend is styled', async () => {
  const app = await fs.readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
  const css = await fs.readFile(new URL('../ui/styles.css', import.meta.url), 'utf8');
  assert.match(app, /popover-hint/, 'renderModelPopover renders the keyboard legend');
  assert.match(app, /Home\/End jump/, 'the legend teaches the keys the popover actually handles');
  assert.match(css, /\.popover-hint\b/, 'the legend has styles of its own');
});
