import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTaskKey,
  verdictHistoryChip,
  verdictHistoryRows,
  verdictTrend,
  verifyHistoryPanelHtml,
} from '../ui/lib/verify-history.js';

const run = (task, overall, extra = {}) => ({ task, overall, counts: { confirmed: 2, refuted: 0, uncertain: 1 }, at: '2026-11-28T10:00:00Z', ...extra });

test('an empty or malformed history produces no rows and no chip', () => {
  assert.deepEqual(verdictHistoryRows(), []);
  assert.deepEqual(verdictHistoryRows('junk'), []);
  assert.equal(verdictHistoryChip(), null);
  assert.equal(verdictHistoryChip([]), null);
  // Entries the backend never wrote are skipped, not rendered as broken rows.
  assert.equal(verdictHistoryChip([null, {}, { task: '   ' }, run('t', 'maybe')]), null);
});

test('rows are newest first and skip malformed entries in between', () => {
  const rows = verdictHistoryRows([run('first', 'confirmed'), { bogus: true }, run('second', 'refuted')]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.task), ['second', 'first']);
  assert.deepEqual(rows.map((r) => r.overall), ['refuted', 'confirmed']);
});

test('a row carries its verdict, tally, and timestamp', () => {
  const [row] = verdictHistoryRows([run('check the fix', 'disputed', { counts: { confirmed: 1, refuted: 1, uncertain: 0 }, at: '2026-11-28T12:00:00Z' })]);
  assert.equal(row.task, 'check the fix');
  assert.equal(row.overall, 'disputed');
  assert.deepEqual(row.counts, { confirmed: 1, refuted: 1, uncertain: 0 });
  assert.equal(row.at, '2026-11-28T12:00:00Z');
});

test('repeat checks carry a trend versus the previous run of the same task', () => {
  const rows = verdictHistoryRows([
    run('Fix   the parser', 'refuted'),
    run('Fix the parser', 'uncertain'),
    run('Fix the parser', 'confirmed'),
    run('other task', 'confirmed'),
  ]);
  const byTask = (task) => rows.filter((r) => r.task === normalizeTaskKey(task));
  // Newest first: the third check improved on the second, which improved on the first.
  const parserRows = byTask('Fix the parser');
  assert.deepEqual(parserRows.map((r) => r.trend), ['improving', 'improving', null]);
  // A task's first check has no trend, and a flat verdict is stable.
  assert.equal(byTask('other task')[0].trend, null);
  assert.equal(verdictHistoryRows([run('t', 'uncertain'), run('t', 'disputed')])[0].trend, 'stable');
});

test('verdict trends rank refuted below uncertain/disputed below confirmed', () => {
  assert.equal(verdictTrend('refuted', 'confirmed'), 'improving');
  assert.equal(verdictTrend('confirmed', 'refuted'), 'regressing');
  assert.equal(verdictTrend('uncertain', 'disputed'), 'stable');
  assert.equal(verdictTrend('disputed', 'confirmed'), 'improving');
});

test('the chip summarizes the tally across every recorded run', () => {
  const chip = verdictHistoryChip([run('a', 'confirmed'), run('b', 'disputed'), run('c', 'refuted'), run('d', 'confirmed')]);
  assert.equal(chip.total, 4);
  assert.deepEqual(chip.tally, { confirmed: 2, disputed: 1, uncertain: 0, refuted: 1 });
  assert.equal(chip.rows.length, 4);
});

test('the panel escapes task text and labels repeat-check trends', () => {
  const chip = verdictHistoryChip([run('a <script> & b', 'refuted'), run('a <script> & b', 'confirmed')]);
  const html = verifyHistoryPanelHtml(chip);
  assert.ok(!html.includes('<script>'), 'task text must never be interpolated raw');
  assert.match(html, /a &lt;script&gt; &amp; b/);
  assert.match(html, /Verdict history \(2 runs\)/);
  assert.match(html, /1 confirmed · 0 disputed · 0 uncertain · 1 refuted/);
  assert.match(html, /↑ improving vs\. previous check/);
  // A task's first check has no trend line to show.
  const firstRun = verifyHistoryPanelHtml(verdictHistoryChip([run('solo', 'confirmed')]));
  assert.ok(!firstRun.includes('vs. previous check'));
});
