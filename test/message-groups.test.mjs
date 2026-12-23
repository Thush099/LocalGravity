import test from 'node:test';
import assert from 'node:assert/strict';
import { groupMessagesForDisplay, keepPartialReply, parsePlanFromOutput } from '../ui/lib/message-groups.js';

test('one turn of assistant and tool messages becomes a single display item', () => {
  const items = groupMessagesForDisplay([
    { role: 'user', content: 'list it' },
    { role: 'assistant', content: '', thinking: 'look first', toolCalls: [{ id: 't1', name: 'list_dir', arguments: { path: '~' } }] },
    { role: 'tool', toolCallId: 't1', content: 'a.txt', ok: true, diff: 'd', images: ['i'] },
    { role: 'assistant', content: 'Here it is.', usage: { model: 'm' }, stoppedEarly: true },
  ]);
  assert.equal(items.length, 2);
  const [user, turn] = items;
  assert.deepEqual([user.type, user.rawStartIndex, user.rawEndIndex], ['user', 0, 0]);
  assert.deepEqual([turn.type, turn.rawStartIndex, turn.rawEndIndex], ['assistant', 1, 3]);
  assert.equal(turn.content, 'Here it is.');
  assert.deepEqual(turn.thinking, ['look first']);
  assert.deepEqual(turn.usage, { model: 'm' });
  assert.equal(turn.stoppedEarly, true);
  assert.equal(turn.truncated, false);
  assert.deepEqual(turn.tools, [
    { id: 't1', name: 'list_dir', arguments: { path: '~' }, status: 'ok', output: 'a.txt', diff: 'd', images: ['i'] },
  ]);
});

test('a tool result is failed by its ok flag, or by its text in sessions saved before the flag', () => {
  const statusOf = (result) =>
    groupMessagesForDisplay([
      { role: 'assistant', toolCalls: [{ id: 't', name: 'run_command', arguments: {} }] },
      { role: 'tool', toolCallId: 't', ...result },
    ])[0].tools[0].status;
  assert.equal(statusOf({ content: 'nothing failed here', ok: true }), 'ok');
  assert.equal(statusOf({ content: 'fine', ok: false }), 'fail');
  assert.equal(statusOf({ content: 'Exit code: 2' }), 'fail');
  assert.equal(statusOf({ content: 'Exit code: 0' }), 'ok');
  assert.equal(statusOf({ content: 'User denied the command' }), 'fail');
});

test('a compaction summary is its own item and does not end the turn around it', () => {
  const items = groupMessagesForDisplay([
    { role: 'user', content: 'Earlier: …', isCompactionSummary: true },
    { role: 'user', content: 'next' },
    { role: 'assistant', content: 'ok' },
  ]);
  assert.deepEqual(items.map((item) => item.type), ['compaction', 'user', 'assistant']);
  assert.deepEqual(groupMessagesForDisplay([]), []);
});

test('plan output is read into steps, and text without steps is no plan', () => {
  assert.deepEqual(parsePlanFromOutput('Plan updated\n[x] Read\n[>] Edit\n[ ] Test'), [
    { text: 'Read', status: 'done' },
    { text: 'Edit', status: 'active' },
    { text: 'Test', status: 'pending' },
  ]);
  assert.equal(parsePlanFromOutput('nothing here'), null);
});

test('a partial reply is kept only when the saved chat has no reply for that turn', () => {
  const user = { role: 'user', content: 'q' };
  const kept = keepPartialReply([user], { content: 'Half', stoppedEarly: true });
  assert.equal(kept.length, 2);
  assert.deepEqual([kept[1].role, kept[1].content, kept[1].stoppedEarly], ['assistant', 'Half', true]);

  const afterTool = [user, { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'x' }] }, { role: 'tool', toolCallId: 't', content: 'r' }];
  assert.equal(keepPartialReply(afterTool, { content: 'Half' }).length, 4);

  const saved = [user, { role: 'assistant', content: 'Half of it', stoppedEarly: true }];
  assert.equal(keepPartialReply(saved, { content: 'Half', stoppedEarly: true }), saved);
  const nothing = [user];
  assert.equal(keepPartialReply(nothing, { content: '  ', stoppedEarly: true }), nothing);
});
