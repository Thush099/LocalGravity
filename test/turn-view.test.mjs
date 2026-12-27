import test from 'node:test';
import assert from 'node:assert/strict';
import { canFoldTurn, followupsFor, stepsOf, turnStepsLabel, visibleWhenFolded } from '../ui/lib/turn-view.js';

const tool = (name, status = 'ok', extra = {}) => ({ id: name, name, status, output: '', images: [], ...extra });
const planTool = (status = 'ok') => tool('update_plan', status);

test('a finished turn is described in one line that names its failures', () => {
  const item = { tools: [tool('read_file'), tool('edit_file'), tool('run_command', 'fail'), tool('read_file')] };
  assert.equal(turnStepsLabel(item), '4 steps · 1 failed');
  assert.equal(turnStepsLabel({ tools: [tool('read_file')] }), '1 step');
});

test('publishing the plan is not counted as a step, and an unfinished plan says so', () => {
  const plan = [{ text: 'a', status: 'done' }, { text: 'b', status: 'done' }, { text: 'c', status: 'pending' }];
  assert.equal(turnStepsLabel({ plan, tools: [planTool(), tool('read_file'), tool('edit_file')] }), '2 steps · plan 2 of 3 done');
  const finished = plan.map((step) => ({ ...step, status: 'done' }));
  assert.equal(turnStepsLabel({ plan: finished, tools: [planTool(), tool('read_file')] }), '1 step');
  assert.equal(turnStepsLabel({ plan: finished, tools: [planTool()] }), 'Plan · 3 of 3 done');
});

test('the plan card is not repeated as a tool card unless it failed', () => {
  assert.deepEqual(stepsOf({ plan: [], tools: [planTool(), tool('read_file')] }).map((t) => t.name), ['read_file']);
  assert.deepEqual(stepsOf({ plan: null, tools: [planTool('fail')] }).map((t) => t.name), ['update_plan']);
});

test('failures and pictures stay visible when the steps are folded', () => {
  assert.equal(visibleWhenFolded(tool('run_command', 'fail')), true);
  assert.equal(visibleWhenFolded(tool('take_screenshot', 'ok', { images: ['abc'] })), true);
  assert.equal(visibleWhenFolded(tool('read_file')), false);
});

test('a turn folds only when nothing in it is still running or waiting for approval', () => {
  assert.equal(canFoldTurn({ tools: [tool('read_file')] }), true);
  assert.equal(canFoldTurn({ isStreaming: true, tools: [tool('read_file')] }), false);
  assert.equal(canFoldTurn({ tools: [tool('read_file'), tool('write_file', 'wait')] }), false);
  assert.equal(canFoldTurn({ tools: [tool('run_command', 'running')] }), false);
  assert.equal(canFoldTurn({ tools: [], thinking: ['hmm'] }), false, 'thinking alone already has its own fold');
});

test('follow-ups are offered only when they fit the reply', () => {
  const labels = (item) => followupsFor(item).map((f) => f.label);
  assert.deepEqual(labels({ content: 'Paris.', tools: [] }), []);
  assert.deepEqual(labels({ content: 'word '.repeat(400), tools: [] }), ['Summarize in 3 bullets']);
  assert.deepEqual(labels({ content: 'Fixed it.', tools: [tool('edit_file')] }), ['Verify & run tests']);
});

test('a reply that stopped early offers to continue, and nothing else', () => {
  for (const item of [{ content: 'Once upon', truncated: true }, { content: 'I stopped at the step limit', stoppedEarly: true }]) {
    const followups = followupsFor({ tools: [tool('edit_file')], ...item });
    assert.deepEqual(followups.map((f) => f.label), ['Continue']);
    assert.match(followups[0].prompt, /continue/i);
  }
});

test('smart follow-ups react to code blocks, tables, and headings and cap at 3', () => {
  const labels = (item) => followupsFor(item).map((f) => f.label);

  assert.deepEqual(
    labels({ content: 'Here you go:\n```js\nconst x = 1;\n```', tools: [] }),
    ['Explain code step by step', 'Write unit tests']
  );

  assert.deepEqual(
    labels({ content: 'Updated:\n```js\nconst x = 1;\n```', tools: [tool('edit_file')] }),
    ['Explain code step by step', 'Verify & run tests']
  );

  assert.deepEqual(
    labels({ content: `${'intro '.repeat(250)}\n\`\`\`js\nconst x = 1;\n\`\`\``, tools: [] }),
    ['Summarize in 3 bullets', 'Explain code step by step', 'Write unit tests']
  );

  assert.deepEqual(
    labels({ content: `${'intro '.repeat(250)}\n\`\`\`js\nconst x = 1;\n\`\`\``, tools: [tool('write_file')] }),
    ['Summarize in 3 bullets', 'Explain code step by step', 'Verify & run tests']
  );

  assert.deepEqual(
    labels({ content: '| Option | Cost |\n| --- | --- |\n| A | $10 |\n| B | $20 |', tools: [] }),
    ['Recommend best option for me']
  );

  assert.deepEqual(
    labels({ content: `## Overview\n${'word '.repeat(55)}`, tools: [] }),
    ['Give a practical example']
  );

  assert.deepEqual(
    labels({ content: '## Short heading\nToo brief.', tools: [] }),
    []
  );
});
