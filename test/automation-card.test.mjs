import test from 'node:test';
import assert from 'node:assert/strict';
import { automationCard } from '../ui/lib/automation-card.js';

test('a hand-edited record with no prompt or name still renders a card', () => {
  // The card template used to read `a.prompt.slice(...)` directly, so one malformed record
  // threw inside the map and blanked the whole Automations list.
  const card = automationCard({ id: 'auto-1' });
  assert.equal(card.name, 'Untitled automation');
  assert.equal(card.preview, '');
  assert.equal(card.lastRun, 'Never run yet');
  assert.equal(card.failure, '');
  assert.equal(card.scheduled, false);
  assert.doesNotThrow(() => automationCard(undefined));
  assert.doesNotThrow(() => automationCard(null));
  assert.equal(automationCard(null).name, 'Untitled automation');
});

test('a long prompt is previewed, not dumped', () => {
  const long = 'x'.repeat(200);
  const card = automationCard({ name: 'Nightly', prompt: long });
  assert.equal(card.preview.length, 143, '140 characters plus an ellipsis');
  assert.ok(card.preview.endsWith('...'));
  assert.equal(automationCard({ prompt: 'short' }).preview, 'short');
});

test('the last run line names the status, and a bad date is not invented', () => {
  const ran = automationCard({
    name: 'Nightly',
    prompt: 'x',
    lastRunAt: '2026-11-21T10:42:41.076Z',
    lastRunStatus: 'error',
    lastRunError: 'Ollama returned 500',
  });
  assert.match(ran.lastRun, /^Last run: .+ \(error\)$/);
  assert.equal(ran.failure, 'Ollama returned 500');

  assert.equal(automationCard({ lastRunAt: 'not-a-date' }).lastRun, 'Never run yet');
  assert.ok(
    automationCard({ lastRunAt: '2026-11-21T10:42:41.076Z' }).lastRun.endsWith('(unknown)'),
    'a run with no recorded status says so rather than leaving the parentheses empty'
  );
});

test('a scheduled record says so, and a manual one does not', () => {
  assert.equal(automationCard({ schedule: { enabled: true, frequency: 'daily' } }).scheduled, true);
  assert.equal(automationCard({ schedule: { enabled: true, frequency: 'daily' } }).frequency, 'daily');
  assert.equal(automationCard({ schedule: { enabled: false } }).scheduled, false);
});
