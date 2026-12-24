import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRunEvent, newLiveItem } from '../ui/lib/run-events.js';

function replay(events) {
  const item = newLiveItem();
  for (const evt of events) applyRunEvent(item, evt);
  return item;
}

test('text and thinking accumulate, and narration before a tool is dropped', () => {
  const item = replay([
    { type: 'thinking_delta', text: 'hm ' },
    { type: 'thinking_delta', text: 'ok' },
    { type: 'text_delta', text: 'Let me look.' },
    { type: 'response_reset' },
    { type: 'text_delta', text: 'The ' },
    { type: 'text_delta', text: 'answer.' },
  ]);
  assert.deepEqual(item.thinking, ['hm ', 'ok']);
  assert.equal(item.content, 'The answer.');
  assert.equal(item.isStreaming, true);
});

test('a tool card follows its call through approval, output and result', () => {
  const item = replay([{ type: 'tool_call', toolCallId: 't1', name: 'run_command', arguments: { command: 'ls' } }]);
  const [tool] = item.tools;
  assert.equal(tool.status, 'running');
  applyRunEvent(item, { type: 'approval_required', toolCallId: 't1', reason: 'writes', preview: 'ls' });
  assert.equal(tool.status, 'wait');
  assert.deepEqual(tool.approval, { reason: 'writes', preview: 'ls' });
  applyRunEvent(item, { type: 'tool_output', toolCallId: 't1', text: 'a\n' });
  applyRunEvent(item, { type: 'tool_output', toolCallId: 't1', text: 'b\n' });
  assert.equal(tool.output, 'a\nb\n');
  applyRunEvent(item, { type: 'tool_result', toolCallId: 't1', ok: false, output: 'boom', diff: '+x', images: ['i'] });
  assert.equal(tool.status, 'fail');
  assert.equal(tool.approval, null);
  assert.deepEqual([tool.output, tool.diff, tool.images], ['boom', '+x', ['i']]);
  assert.ok(tool.durationMs >= 0);
});

test('events for an unknown tool or of an unknown type change nothing', () => {
  const item = replay([
    { type: 'tool_output', toolCallId: 'nope', text: 'x' },
    { type: 'tool_result', toolCallId: 'nope', ok: true },
    { type: 'context_stats', tokens: 5 },
  ]);
  assert.deepEqual(item, newLiveItem());
});

test('plans replace each other and lessons are not repeated', () => {
  const item = replay([
    { type: 'plan_update', plan: [{ text: 'a', status: 'done' }] },
    { type: 'self_improved', lessons: ['one', 'two'] },
    { type: 'self_improved', lessons: ['two', 'three'] },
    { type: 'self_improved', resolvedModel: 'm' },
  ]);
  assert.deepEqual(item.plan, [{ text: 'a', status: 'done' }]);
  assert.deepEqual(item.selfImprovedLessons, ['one', 'two', 'three']);
  applyRunEvent(item, { type: 'plan_update', plan: 'broken' });
  assert.equal(item.plan, null);
});
