import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVerifierPrompt,
  parseVerifierVerdict,
  summarizeVerifications,
  runVerifiers,
  verifyTaskTool,
  normalizeTaskKey,
  recordVerdictHistory,
  priorVerdictsFor,
  formatPriorVerdicts,
  verdictTrend,
  buildVerificationReport,
} from '../backend/tools/agent-tool.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

test('buildVerifierPrompt names the task, the answer, and the verdict contract', () => {
  const prompt = buildVerifierPrompt('Is 2+2 4?', 'Yes, 2+2 is 4.');
  assert.match(prompt, /Is 2\+2 4\?/);
  assert.match(prompt, /Yes, 2\+2 is 4\./);
  assert.match(prompt, /VERDICT: CONFIRMED/);
  assert.match(prompt, /VERDICT: REFUTED/);
  assert.match(prompt, /VERDICT: UNCERTAIN/);
  assert.match(prompt, /Do not modify any files/);
});

test('parseVerifierVerdict reads the verdict line, last one wins', () => {
  assert.equal(parseVerifierVerdict('Looks right.\nVERDICT: CONFIRMED'), 'confirmed');
  assert.equal(parseVerifierVerdict('No.\nVERDICT: REFUTED'), 'refuted');
  assert.equal(parseVerifierVerdict('Not sure.\nVERDICT: UNCERTAIN'), 'uncertain');
  assert.equal(parseVerifierVerdict('verdict: confirmed'), 'confirmed', 'case-insensitive');
  assert.equal(
    parseVerifierVerdict('VERDICT: CONFIRMED\nWait, I found a flaw.\nVERDICT: REFUTED'),
    'refuted',
    'a verifier that reconsiders ends on its final call'
  );
  assert.equal(parseVerifierVerdict('no verdict line here'), 'uncertain');
  assert.equal(parseVerifierVerdict(''), 'uncertain');
});

test('summarizeVerifications only agrees on unanimity and surfaces the split', () => {
  assert.deepEqual(summarizeVerifications([
    { verdict: 'confirmed' },
    { verdict: 'confirmed' },
  ]), { overall: 'confirmed', counts: { confirmed: 2, refuted: 0, uncertain: 0 }, total: 2 });
  assert.equal(summarizeVerifications([
    { verdict: 'refuted' },
    { verdict: 'refuted' },
  ]).overall, 'refuted');
  assert.equal(summarizeVerifications([
    { verdict: 'confirmed' },
    { verdict: 'refuted' },
  ]).overall, 'disputed');
  assert.equal(summarizeVerifications([
    { verdict: 'confirmed' },
    { verdict: 'uncertain' },
  ]).overall, 'uncertain', 'one confirmation without agreement stays uncertain');
  assert.equal(summarizeVerifications([
    { verdict: 'uncertain' },
    { verdict: 'uncertain' },
  ]).overall, 'uncertain');
  assert.equal(summarizeVerifications([]).overall, 'uncertain');
});

test('runVerifiers runs the verifiers in parallel and aggregates their verdicts', async () => {
  const delays = [120, 140];
  const calls = [];
  const started = Date.now();
  const { results, summary, elapsedMs } = await runVerifiers({
    task: 'Is 2+2 4?',
    answer: 'Yes.',
    count: 2,
    runTurn: async ({ index }) => {
      calls.push(index);
      await new Promise((resolve) => setTimeout(resolve, delays[index]));
      return index === 0 ? 'VERDICT: CONFIRMED' : 'VERDICT: REFUTED';
    },
  });
  const wall = Date.now() - started;
  assert.deepEqual(calls.sort(), [0, 1]);
  assert.ok(wall < delays[0] + delays[1], `verifiers overlapped (took ${wall}ms, serial would be ${delays[0] + delays[1]}ms)`);
  assert.equal(results.length, 2);
  assert.equal(results[0].verdict, 'confirmed');
  assert.equal(results[1].verdict, 'refuted');
  assert.equal(summary.overall, 'disputed');
  assert.ok(elapsedMs >= 0);
});

test('runVerifiers clamps the verifier count to 2-3', async () => {
  let turnCount = 0;
  await runVerifiers({
    task: 't', answer: 'a', count: 99,
    runTurn: async () => { turnCount += 1; return 'VERDICT: CONFIRMED'; },
  });
  assert.equal(turnCount, 3, 'never more than 3 verifiers');
  await runVerifiers({
    task: 't', answer: 'a', count: 1,
    runTurn: async () => { turnCount += 1; return 'VERDICT: CONFIRMED'; },
  });
  assert.equal(turnCount, 5, 'never fewer than 2 verifiers');
});

test('runVerifiers counts an errored verifier as uncertain instead of failing the review', async () => {
  const { results, summary } = await runVerifiers({
    task: 't', answer: 'a', count: 2,
    runTurn: async ({ index }) => {
      if (index === 0) throw new Error('provider down');
      return 'VERDICT: CONFIRMED';
    },
  });
  assert.equal(results[0].verdict, 'uncertain');
  assert.equal(results[0].error, 'provider down');
  assert.equal(summary.overall, 'uncertain', 'one confirmation plus one failure is not agreement');
});

test('verifyTaskTool rejects an incomplete request before spawning any verifier', async () => {
  const noTask = await verifyTaskTool({ answer: 'x' }, {});
  assert.equal(noTask.ok, false);
  assert.match(noTask.error, /task is required/);
  const noAnswer = await verifyTaskTool({ task: 'x' }, {});
  assert.equal(noAnswer.ok, false);
  assert.match(noAnswer.error, /answer is required/);
});

test('normalizeTaskKey matches the same task across whitespace differences', () => {
  assert.equal(normalizeTaskKey('  Is   2+2  4?\n'), 'Is 2+2 4?');
  assert.equal(normalizeTaskKey('Is 2+2 4?'), normalizeTaskKey('Is  2+2\n4?'));
  assert.notEqual(normalizeTaskKey('Is 2+2 4?'), normalizeTaskKey('Is 2+2 5?'));
});

test('recordVerdictHistory appends runs and keeps only the most recent entries', () => {
  let history = [];
  for (let i = 0; i < 5; i += 1) {
    history = recordVerdictHistory(history, { task: `t${i}`, overall: 'confirmed' }, 3);
  }
  assert.equal(history.length, 3, 'old entries fall off the end');
  assert.deepEqual(history.map((h) => h.task), ['t2', 't3', 't4'], 'most recent survive in order');
  assert.deepEqual(recordVerdictHistory(undefined, { task: 't' }, 3).length, 1, 'a missing history starts fresh');
});

test('priorVerdictsFor finds earlier verdicts for the same task only', () => {
  const history = [
    { task: 'Is 2+2 4?', overall: 'refuted' },
    { task: 'Is 2+2 5?', overall: 'confirmed' },
    { task: 'Is  2+2  4?', overall: 'confirmed' },
  ];
  const priors = priorVerdictsFor(history, 'Is 2+2 4?');
  assert.equal(priors.length, 2, 'whitespace-insensitive match');
  assert.deepEqual(priors.map((p) => p.overall), ['refuted', 'confirmed']);
  assert.equal(priorVerdictsFor(history, 'something else').length, 0);
  assert.equal(priorVerdictsFor([], 'Is 2+2 4?').length, 0);
});

test('formatPriorVerdicts renders each earlier run with its verdict, tally, and answer', () => {
  const lines = formatPriorVerdicts([
    {
      task: 't',
      overall: 'refuted',
      counts: { confirmed: 0, refuted: 2, uncertain: 0 },
      answerExcerpt: 'Yes, 2+2 is 4.',
      at: '2026-11-28T10:00:00.000Z',
    },
  ]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2026-11-28T10:00:00\.000Z/);
  assert.match(lines[0], /REFUTED/);
  assert.match(lines[0], /0 confirmed, 2 refuted, 0 uncertain/);
  assert.match(lines[0], /answer: "Yes, 2\+2 is 4\."/);
});

test('verdictTrend reads the direction of travel from the earliest prior verdict', () => {
  assert.equal(verdictTrend([{ overall: 'refuted' }], 'confirmed'), 'improving');
  assert.equal(verdictTrend([{ overall: 'uncertain' }], 'confirmed'), 'improving');
  assert.equal(verdictTrend([{ overall: 'confirmed' }], 'refuted'), 'regressing');
  assert.equal(verdictTrend([{ overall: 'confirmed' }], 'uncertain'), 'regressing');
  assert.equal(verdictTrend([{ overall: 'uncertain' }], 'uncertain'), 'stable');
  assert.equal(verdictTrend([{ overall: 'confirmed' }], 'confirmed'), 'stable');
  assert.equal(verdictTrend([{ overall: 'disputed' }], 'confirmed'), 'improving', 'a split verdict sits at the middle rank');
  assert.equal(verdictTrend([{ overall: 'disputed' }], 'refuted'), 'regressing');
  assert.equal(verdictTrend([{ overall: 'refuted' }], 'disputed'), 'improving');
  assert.equal(verdictTrend([{ overall: 'nonsense' }], 'uncertain'), 'stable', 'an unknown verdict reads as the middle rank');
  assert.equal(verdictTrend([], 'confirmed'), null, 'no priors means no trend to report');
  assert.equal(verdictTrend(undefined, 'confirmed'), null);
});

test('verdictTrend compares against the earliest prior, not the most recent', () => {
  const priors = [{ overall: 'confirmed' }, { overall: 'refuted' }];
  assert.equal(verdictTrend(priors, 'confirmed'), 'stable', 'the call started confirmed and is confirmed again');
});

test('buildVerificationReport shows prior verdicts on a repeat check, none on the first', () => {
  const results = [{ index: 0, verdict: 'confirmed', text: 'Checks out.\nVERDICT: CONFIRMED' }];
  const summary = { overall: 'confirmed', counts: { confirmed: 1, refuted: 0, uncertain: 0 }, total: 1 };
  const first = buildVerificationReport({ results, summary, elapsedMs: 1200, priors: [] });
  assert.match(first, /Overall verdict: CONFIRMED \(1 confirmed, 0 refuted, 0 uncertain\)/);
  assert.ok(!first.includes('Prior verdicts'), 'a first check has no history to show');
  const repeat = buildVerificationReport({
    results,
    summary,
    elapsedMs: 1200,
    priors: [{ overall: 'refuted', counts: { confirmed: 0, refuted: 1, uncertain: 0 }, at: 'earlier', answerExcerpt: 'old' }],
  });
  assert.match(repeat, /Prior verdicts for this task in this session \(1\) — improving:/, 'the header states the trend versus the earliest prior');
  assert.match(repeat, /REFUTED/);
});

test('verifyTaskTool records verdict history on the session and shows it on a repeat check', async () => {
  const session = { id: 's1', messages: [] };
  let runCount = 0;
  const fakeRunVerifiers = async () => {
    runCount += 1;
    const overall = runCount === 1 ? 'refuted' : 'confirmed';
    return {
      results: [{ index: 0, verdict: overall, text: `VERDICT: ${overall.toUpperCase()}` }],
      summary: {
        overall,
        counts: { confirmed: overall === 'confirmed' ? 1 : 0, refuted: overall === 'refuted' ? 1 : 0, uncertain: 0 },
        total: 1,
      },
      elapsedMs: 5,
    };
  };
  const first = await verifyTaskTool({ task: 'Is 2+2 4?', answer: 'Yes.' }, { session }, { runVerifiers: fakeRunVerifiers });
  assert.equal(first.ok, true);
  assert.ok(!first.output.includes('Prior verdicts'), 'the first check starts from a blank slate');
  assert.equal(session.verifyTaskHistory.length, 1, 'the run is recorded on the session');
  assert.equal(session.verifyTaskHistory[0].overall, 'refuted');
  const second = await verifyTaskTool(
    { task: 'Is   2+2  4?', answer: 'Yes, re-checked.' },
    { session },
    { runVerifiers: fakeRunVerifiers }
  );
  assert.match(second.output, /Prior verdicts for this task in this session \(1\) — improving:/);
  assert.match(second.output, /REFUTED/, 'the earlier refutation is visible on the repeat check');
  assert.equal(session.verifyTaskHistory.length, 2);
  assert.equal(session.verifyTaskHistory[1].overall, 'confirmed');
});

test('verifyTaskTool without a session verifies but keeps no history', async () => {
  const fakeRunVerifiers = async () => ({
    results: [],
    summary: { overall: 'uncertain', counts: { confirmed: 0, refuted: 0, uncertain: 0 }, total: 0 },
    elapsedMs: 1,
  });
  const result = await verifyTaskTool({ task: 't', answer: 'a' }, {}, { runVerifiers: fakeRunVerifiers });
  assert.equal(result.ok, true);
  assert.ok(!result.output.includes('Prior verdicts'));
});

test('registry exposes verify_task with the task/answer contract', () => {
  const definition = TOOL_DEFINITIONS.find((t) => t.function?.name === 'verify_task');
  assert.ok(definition, 'verify_task is registered');
  assert.deepEqual(definition.function.parameters.required, ['task', 'answer']);
  assert.ok(definition.function.parameters.properties.verifiers, 'verifier count is adjustable');
  assert.match(definition.function.description, /parallel/i);
});
