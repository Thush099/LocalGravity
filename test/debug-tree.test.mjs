import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDebugTree,
  countDebugTreeNodes,
  debugTreeCanvasHtml,
  debugTreePanelHtml,
  excerpt,
  statusLabel,
  turnMeta,
} from '../ui/lib/debug-tree.js';

const turn = {
  plan: [
    { text: 'Inspect the repo', status: 'done' },
    { text: 'Patch the bug', status: 'active' },
    { text: 'Run the tests', status: 'pending' },
  ],
  thinking: ['Need to look at ', 'the parser first.'],
  tools: [
    {
      id: 't1',
      name: 'read_file',
      arguments: { path: 'src/a.js' },
      status: 'ok',
      output: 'file body here',
      durationMs: 1200,
    },
    {
      id: 't2',
      name: 'edit_file',
      arguments: { path: 'src/a.js' },
      status: 'fail',
      output: 'patch rejected',
      diff: '@@ -1 +1 @@\n-old\n+new',
      approval: { reason: 'Writes to disk' },
    },
    { id: 't3', name: 'inspect_media', arguments: { path: 'shot.png' }, status: 'wait', images: ['a', 'b'] },
  ],
  content: 'All done.',
  usage: { durationMs: 4300, completionTokens: 812 },
};

test('excerpt keeps short text and marks how much a long one drops', () => {
  assert.equal(excerpt('short'), 'short');
  const long = 'x'.repeat(500);
  const cut = excerpt(long, 100);
  assert.ok(cut.startsWith('x'.repeat(100)));
  assert.ok(cut.includes('500 chars total'), 'never a silent cut');
  assert.equal(excerpt(null), '');
});

test('statusLabel maps statuses to short honest badges', () => {
  assert.equal(statusLabel('ok'), 'Done');
  assert.equal(statusLabel('fail'), 'Failed');
  assert.equal(statusLabel('wait'), 'Approval');
  assert.equal(statusLabel('running'), 'Running');
  assert.equal(statusLabel(''), '');
  assert.equal(statusLabel(undefined), '');
});

test('turnMeta reports duration and tokens only when real', () => {
  assert.equal(turnMeta({ durationMs: 4300, completionTokens: 812 }), '4.3s · 812 tok');
  assert.equal(turnMeta({ durationMs: 40, completionTokens: 0 }), '');
  assert.equal(turnMeta(undefined), '');
});

test('buildDebugTree groups a turn into plan, reasoning, tools, and answer phases', () => {
  const tree = buildDebugTree(turn);
  assert.equal(tree.kind, 'turn');
  assert.deepEqual(tree.children.map((c) => c.label), ['Plan', 'Reasoning', 'Tool calls', 'Answer']);
  const plan = tree.children[0];
  assert.equal(plan.meta, '1/3 steps');
  assert.deepEqual(plan.children.map((c) => c.status), ['ok', 'running', '']);
  const answer = tree.children[3];
  assert.equal(answer.detail, 'All done.');
  assert.equal(answer.meta, '4.3s · 812 tok');
});

test('tool nodes carry status, timing, and detail leaves for args, results, and diffs', () => {
  const tools = buildDebugTree(turn).children.find((c) => c.label === 'Tool calls');
  assert.equal(tools.meta, '3 executed');
  const [okTool, failTool, mediaTool] = tools.children;
  assert.equal(okTool.status, 'ok');
  assert.equal(okTool.meta, '1.2s');
  assert.deepEqual(okTool.children.map((c) => c.label), ['Arguments', 'Result']);
  assert.deepEqual(failTool.children.map((c) => c.label), ['Arguments', 'Result', 'Diff', 'Approval requested']);
  assert.equal(failTool.children.find((c) => c.label === 'Diff').meta, '3 lines');
  assert.deepEqual(mediaTool.children.map((c) => c.label), ['Arguments', 'Media frames']);
});

test('toolLabel maps tool names to friendlier labels when supplied', () => {
  const tree = buildDebugTree(turn, {
    toolLabel: (t) => ({ label: `Human: ${t.name}`, subtitle: t.arguments.path }),
  });
  const tools = tree.children.find((c) => c.label === 'Tool calls');
  assert.equal(tools.children[0].label, 'Human: read_file');
  assert.equal(tools.children[0].subtitle, 'src/a.js');
});

test('an empty turn still becomes a valid tree with an answer node', () => {
  const tree = buildDebugTree({});
  assert.deepEqual(tree.children.map((c) => c.label), ['Answer']);
  assert.equal(tree.children[0].detail, '');
  assert.equal(countDebugTreeNodes(tree), 2);
});

test('countDebugTreeNodes counts every node in the tree', () => {
  const tree = buildDebugTree(turn);
  // 1 turn + 4 phases + 3 plan steps + 3 tool nodes + (2 + 4 + 2) tool detail leaves
  assert.equal(countDebugTreeNodes(tree), 19);
  assert.equal(countDebugTreeNodes(null), 0);
});

test('debugTreeHtml nests expandable details and escapes every label and detail', () => {
  const tree = buildDebugTree({
    tools: [{ id: 'x', name: '<script>alert(1)</script>', arguments: { k: '<b>' }, status: 'ok' }],
    content: 'ok',
  });
  const html = debugTreePanelHtml({
    tools: [{ id: 'x', name: '<script>alert(1)</script>', arguments: { k: '<b>' }, status: 'ok' }],
    content: 'ok',
  });
  assert.ok(html.includes('<details open>'), 'branches start expanded');
  assert.ok(html.includes('debug-tree'), 'tree markup present');
  assert.ok(!html.includes('<script>'), 'labels never leak markup');
  assert.ok(html.includes('&lt;script&gt;'), 'labels are escaped');
  assert.ok(html.includes('&lt;b&gt;'), 'argument details are escaped');
  assert.ok(debugTreePanelHtml(null).includes('debug-tree'), 'a missing turn still renders a tree shell');
  assert.ok(tree.kind === 'turn');
});

test('debugTreeCanvasHtml is a self-contained document with the turn header', () => {
  const html = debugTreeCanvasHtml(turn, {
    toolLabel: (t) => ({ label: t.name, subtitle: '' }),
  });
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(html.includes('Chain-of-thought debug tree'));
  assert.ok(html.includes('3 tool calls · 19 nodes'));
  assert.ok(html.includes('read_file'));
  assert.ok(html.includes('<style>'), 'canvas tree styles itself (no external CSS)');
});
