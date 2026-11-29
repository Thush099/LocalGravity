import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVerifierPrompt,
  parseVerifierVerdict,
  summarizeVerifications,
  runVerifiers,
  verifyTaskTool,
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

test('registry exposes verify_task with the task/answer contract', () => {
  const definition = TOOL_DEFINITIONS.find((t) => t.function?.name === 'verify_task');
  assert.ok(definition, 'verify_task is registered');
  assert.deepEqual(definition.function.parameters.required, ['task', 'answer']);
  assert.ok(definition.function.parameters.properties.verifiers, 'verifier count is adjustable');
  assert.match(definition.function.description, /parallel/i);
});
