// Session-scoped verify_task verdict history, surfaced as the tappable chip in the
// session header.
//
// The history itself is recorded by the backend (backend/tools/agent-tool.mjs →
// recordVerdictHistory) and persists with the session; this module only shapes it for
// display — pure model + HTML builder (no DOM access) so the chip logic is unit-testable.

import { escapeHtml } from './markdown.js';

// Verdicts rank refuted < uncertain/disputed < confirmed, matching the backend's
// verdictTrend so the chip and the verification report never disagree about direction.
const VERDICT_RANKS = { refuted: 0, uncertain: 1, disputed: 1, confirmed: 2 };

/** Whether a string is one of the verdicts the backend records — own keys only, so a
 * verdict of "constructor" can never pass as real. */
function isVerdict(value) {
  return typeof value === 'string' && Object.hasOwn(VERDICT_RANKS, value);
}

/** The matching key for repeat checks: a task compared on its words alone (indentation
 * and line-wrap differences ignored), matching the backend's normalizeTaskKey so the
 * chip groups the same runs the verification report does. */
export function normalizeTaskKey(task) {
  return String(task || '').trim().replace(/\s+/g, ' ');
}

function normalizeCounts(counts) {
  const source = counts && typeof counts === 'object' ? counts : {};
  return {
    confirmed: Number(source.confirmed) || 0,
    refuted: Number(source.refuted) || 0,
    uncertain: Number(source.uncertain) || 0,
  };
}

/** How one run's overall verdict ranks against another: 'improving', 'regressing', or
 * 'stable'. Both verdicts rank on the same scale, and unknown verdicts count as the
 * middle rank. */
export function verdictTrend(fromOverall, toOverall) {
  const before = Object.hasOwn(VERDICT_RANKS, fromOverall) ? VERDICT_RANKS[fromOverall] : 1;
  const now = Object.hasOwn(VERDICT_RANKS, toOverall) ? VERDICT_RANKS[toOverall] : 1;
  if (now > before) return 'improving';
  if (now < before) return 'regressing';
  return 'stable';
}

/** One display row per recorded verification run, newest first. Rows for the same task
 * (compared on its words) carry a `trend` versus the chronologically previous run of
 * that task — null on a task's first check. Entries the backend never wrote (no task, an
 * unknown verdict) are skipped instead of rendering a broken row. */
export function verdictHistoryRows(history = []) {
  const entries = (Array.isArray(history) ? history : []).filter(
    (entry) => entry && typeof entry === 'object' && normalizeTaskKey(entry.task) && isVerdict(entry.overall)
  );
  const seenOverall = new Map();
  return entries
    .map((entry) => {
      const key = normalizeTaskKey(entry.task);
      const previous = seenOverall.get(key);
      seenOverall.set(key, entry.overall);
      return {
        task: key,
        overall: entry.overall,
        counts: normalizeCounts(entry.counts),
        at: typeof entry.at === 'string' ? entry.at : '',
        trend: previous ? verdictTrend(previous, entry.overall) : null,
      };
    })
    .reverse();
}

/** The tappable chip's model: null when the session has no recorded verdicts, otherwise
 * the run count, the tally across every verdict, and the display rows. */
export function verdictHistoryChip(history = []) {
  const rows = verdictHistoryRows(history);
  if (rows.length === 0) return null;
  const tally = { confirmed: 0, disputed: 0, uncertain: 0, refuted: 0 };
  for (const row of rows) tally[row.overall] += 1;
  return { total: rows.length, tally, rows };
}

/** One chip row: verdict badge, tally, time, task, and — on a repeat check — the trend
 * arrow so the direction reads at a glance. */
function rowHtml(row) {
  const counts = row.counts;
  const tally = `${counts.confirmed} confirmed, ${counts.refuted} refuted, ${counts.uncertain} uncertain`;
  const trendLabel = { improving: '↑ improving', regressing: '↓ regressing', stable: '→ stable' }[row.trend] || '';
  return `<div class="verify-history-row">
    <div class="verify-history-row-top">
      <span class="verify-verdict verify-verdict-${escapeHtml(row.overall)}">${escapeHtml(row.overall.toUpperCase())}</span>
      <span class="verify-history-tally">(${escapeHtml(tally)})</span>
      ${row.at ? `<span class="verify-history-at">${escapeHtml(row.at)}</span>` : ''}
    </div>
    <div class="verify-history-task">${escapeHtml(row.task)}</div>
    ${trendLabel ? `<div class="verify-history-trend">${escapeHtml(trendLabel)} vs. previous check</div>` : ''}
  </div>`;
}

/** The chip's popover HTML: a tally line over the per-run rows (newest first). */
export function verifyHistoryPanelHtml(chip) {
  const tally = chip.tally;
  const tallyLine = `${tally.confirmed} confirmed · ${tally.disputed} disputed · ${tally.uncertain} uncertain · ${tally.refuted} refuted`;
  return `<div class="popover-group-title">Verdict history (${chip.total} ${chip.total === 1 ? 'run' : 'runs'})</div>
    <div class="verify-history-tally-line">${escapeHtml(tallyLine)}</div>
    ${chip.rows.map(rowHtml).join('')}`;
}
