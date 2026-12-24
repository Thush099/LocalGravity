import test from 'node:test';
import assert from 'node:assert/strict';
import { learningNotesHtml } from '../ui/lib/learning-notes.js';
import { groupMessagesForDisplay } from '../ui/lib/message-groups.js';
import { applyRunEvent, newLiveItem } from '../ui/lib/run-events.js';

test('a reply says which taught skill it used, live and after reloading the chat', () => {
  const live = newLiveItem();
  applyRunEvent(live, { type: 'skill_used', slug: 'weekly-report' });
  const [, reloaded] = groupMessagesForDisplay([
    { role: 'user', content: 'do my weekly report', skillUsed: 'weekly-report' },
    { role: 'assistant', content: 'Done.' },
  ]);
  for (const item of [live, reloaded]) {
    const html = learningNotesHtml(item);
    assert.match(html, /Used your skill/);
    assert.match(html, /data-open-skill="weekly-report"/);
  }
});

test('the note belongs to one reply only', () => {
  const items = groupMessagesForDisplay([
    { role: 'user', content: 'report', skillUsed: 'weekly-report' },
    { role: 'assistant', content: 'Done.' },
    { role: 'user', content: 'thanks' },
    { role: 'assistant', content: 'Any time.' },
  ]);
  assert.equal(learningNotesHtml(items[3]), '');
});

test('what was remembered or forgotten is shown with a way to edit it', () => {
  const item = { tools: [{ name: 'save_knowledge', status: 'ok', output: 'Remembered: The office is on Main Street\nForgot: The office is on High Street' }] };
  const html = learningNotesHtml(item);
  assert.match(html, /Remembered/);
  assert.match(html, /The office is on Main Street/);
  assert.match(html, /Forgot/);
  assert.match(html, /data-open-knowledge="MEMORY"/);
});

test('a failed save claims nothing, and stored text cannot inject markup', () => {
  assert.equal(learningNotesHtml({ tools: [{ name: 'save_knowledge', status: 'fail', output: 'Remembered: x' }] }), '');
  assert.equal(learningNotesHtml({ tools: [{ name: 'read_file', status: 'ok', output: 'Remembered: x' }] }), '');
  const html = learningNotesHtml({ skillUsed: '"><img src=x>', selfImprovedLessons: ['<b>hi</b>'], tools: [{ name: 'save_knowledge', status: 'ok', output: 'Remembered: <script>1</script>' }] });
  assert.doesNotMatch(html, /<img|<b>|<script>/);
});

test('lessons from mistakes are listed', () => {
  assert.match(learningNotesHtml({ selfImprovedLessons: ['Use move_file for names with spaces'] }), /Learned from a mistake[\s\S]*Use move_file/);
});
