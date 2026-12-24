import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlanHtml,
  buildToolsHtml,
  formatTelemetryBadge,
  formatToolDisplayMeta,
  permissionHintHtml,
} from '../ui/lib/tool-cards.js';

const tool = (extra) => ({ id: 't1', name: 'run_command', arguments: { command: 'ls' }, status: 'ok', output: '', diff: '', images: [], ...extra });

test('a tool card escapes its id, output, arguments and approval text', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const html = buildToolsHtml([
    tool({ id: evil, arguments: { command: evil }, output: evil }),
    tool({ name: evil, arguments: { note: evil } }),
    tool({ status: 'wait', approval: { reason: evil, preview: evil } }),
    tool({ name: 'write_file', status: 'wait', approval: { reason: evil, preview: evil } }),
    tool({ diff: `+${evil}\n-old` }),
  ]);
  assert.ok(!html.includes('<img src=x'), 'tool text must never reach innerHTML unescaped');
  assert.match(html, /&lt;img src=x/);
});

test('a card names its state, and an edited command survives a redraw', () => {
  assert.match(buildToolsHtml([tool()]), /tool-badge ok">Done</);
  assert.match(buildToolsHtml([tool({ status: 'fail' })]), /tool-badge fail">Failed</);
  assert.match(buildToolsHtml([tool({ status: 'running' })]), />Running</);
  const waiting = buildToolsHtml([tool({ status: 'wait', approval: { preview: 'rm a', editedValue: 'rm b' } })]);
  assert.match(waiting, /Needs approval/);
  assert.match(waiting, /value="rm b"/);
});

test('long output folds once the tool is done, and compact cards show one line', () => {
  const output = 'line\n'.repeat(200);
  assert.doesNotMatch(buildToolsHtml([tool({ status: 'running', output })]), /<details/);
  assert.match(buildToolsHtml([tool({ output })]), /Output · 201 lines/);
  assert.match(buildToolsHtml([tool({ output: 'a\nb\nc' })], { compact: true }), /<summary>a · b<\/summary>/);
});

test('labels fall back to the raw tool name and survive odd arguments', () => {
  assert.deepEqual(formatToolDisplayMeta(tool()), { label: 'Shell Command', subtitle: 'ls' });
  assert.deepEqual(formatToolDisplayMeta({ name: 'mystery' }), { label: 'mystery', subtitle: '' });
  assert.deepEqual(formatToolDisplayMeta({ name: 'delegate_task', arguments: {} }), { label: 'Delegate Sub-task', subtitle: '' });
});

test('a macOS denial offers the Privacy settings button', () => {
  assert.match(permissionHintHtml(tool({ output: 'ls: Operation not permitted' })), /data-privacy-pane="allfiles"/);
  assert.equal(permissionHintHtml(tool({ output: 'all good' })), '');
});

test('the plan panel counts finished steps, and the telemetry badge skips missing numbers', () => {
  const html = buildPlanHtml({ plan: [{ text: '<b>', status: 'done' }, { text: 'x', status: 'active' }] });
  assert.match(html, /1\/2/);
  assert.match(html, /&lt;b&gt;/);
  assert.equal(buildPlanHtml({ plan: null }), '');
  assert.match(formatTelemetryBadge({ durationMs: 2000, completionTokens: 40 }), /2\.0s · 40 tok · 20\.0 tok\/s/);
  assert.equal(formatTelemetryBadge({}), '');
});
