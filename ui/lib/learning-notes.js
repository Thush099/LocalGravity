/**
 * The notes under a reply that say what the app was taught: the skill it used, what it
 * remembered or forgot, and the lessons it drew from a mistake. Each opens what it names.
 */
import { escapeHtml } from './markdown.js';

const openButton = (attribute, value, label) =>
  `<button type="button" class="learning-open" ${attribute}="${escapeHtml(value)}">${escapeHtml(label)}</button>`;

const note = (label, text, button) =>
  `<div class="learning-note"><span class="learning-label">${label}</span><span class="learning-text">${escapeHtml(text)}</span>${button}</div>`;

export function learningNotesHtml(item) {
  const notes = [];
  if (item.skillUsed) notes.push(note('Used your skill', item.skillUsed, openButton('data-open-skill', item.skillUsed, 'View')));

  for (const tool of item.tools || []) {
    if (tool.name !== 'save_knowledge' || tool.status !== 'ok') continue;
    for (const [, label, text] of String(tool.output || '').matchAll(/^(Remembered|Forgot): (.+)$/gm)) {
      notes.push(note(label, text, openButton('data-open-knowledge', 'MEMORY', 'Edit memory')));
    }
  }

  for (const lesson of item.selfImprovedLessons || []) {
    notes.push(note('Learned from a mistake', lesson, openButton('data-open-knowledge', 'LEARNED_FIXES', 'Edit lessons')));
  }
  return notes.join('');
}
