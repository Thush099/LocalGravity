import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFallbackToolCalls, extractInlineThinking } from '../backend/providers/tool-parser.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

const parse = (text) => extractFallbackToolCalls(text, TOOL_DEFINITIONS);

test('a Qwen tool call written as plain text runs, with or without its wrapper', () => {
  const inner = '<function=read_file>\n<parameter=path>\nnotes.md\n</parameter>\n</function>';
  for (const text of [`<tool_call>\n${inner}\n</tool_call>`, inner]) {
    const { toolCalls, cleanedText } = parse(`Let me look.\n${text}`);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, 'read_file');
    assert.deepEqual(toolCalls[0].arguments, { path: 'notes.md' });
    assert.equal(toolCalls[0].parseError, undefined);
    assert.equal(cleanedText, 'Let me look.');
  }
});

test('plain-text values are converted to the types the tool declares', () => {
  const { toolCalls } = parse(
    '<tool_call><function=read_file><parameter=path>a.txt</parameter><parameter=start_line>12</parameter></function></tool_call>' +
      '<tool_call><function=list_dir><parameter=path>.</parameter><parameter=recursive>true</parameter></function></tool_call>'
  );
  assert.deepEqual(toolCalls[0].arguments, { path: 'a.txt', start_line: 12 });
  assert.deepEqual(toolCalls[1].arguments, { path: '.', recursive: true });
});

test('list and object values are parsed when the tool declares them', () => {
  const { toolCalls } = parse(
    '<function=update_plan><parameter=steps>[{"text":"Read it","status":"active"}]</parameter></function>'
  );
  assert.deepEqual(toolCalls[0].arguments.steps, [{ text: 'Read it', status: 'active' }]);
});

test('file content that looks like JSON or numbers stays exactly as written', () => {
  const content = '{\n  "name": "demo",\n  "version": 2\n}';
  const { toolCalls } = parse(
    `<function=write_file>\n<parameter=path>\npackage.json\n</parameter>\n<parameter=content>\n${content}\n</parameter>\n</function>`
  );
  assert.equal(toolCalls[0].arguments.content, content);
});

test('indentation inside a multi-line value survives', () => {
  const { toolCalls } = parse(
    '<function=write_file><parameter=path>a.py</parameter><parameter=content>\n    if x:\n        y()\n</parameter></function>'
  );
  assert.equal(toolCalls[0].arguments.content, '    if x:\n        y()');
});

test('a missing closing tag does not lose the call', () => {
  const { toolCalls } = parse('<tool_call>\n<function=read_file>\n<parameter=path>\nnotes.md\n</parameter>\n</tool_call>');
  assert.deepEqual(toolCalls.map((c) => [c.name, c.arguments]), [['read_file', { path: 'notes.md' }]]);
});

test('unfinished or orphaned thinking never reaches the reply', () => {
  assert.deepEqual(extractInlineThinking('<think>I should look at the file and then'), {
    cleanedText: '',
    thinkingText: 'I should look at the file and then',
  });
  assert.deepEqual(extractInlineThinking('weighing it up</think>\nThe answer is 4.'), {
    cleanedText: 'The answer is 4.',
    thinkingText: 'weighing it up',
  });
  assert.deepEqual(extractInlineThinking('<think>a</think>Yes.'), { cleanedText: 'Yes.', thinkingText: 'a' });
});

test('a reply that only talks about these tags is left alone', () => {
  for (const text of [
    'Qwen starts a call with `<function=name>` and then lists the parameters.',
    'Wrap the call in a <tool_call> tag, then close it.',
  ]) {
    assert.deepEqual(parse(text), { cleanedText: text, toolCalls: [] });
  }
  for (const text of [
    'The model ends its reasoning with `</think>` and then answers.',
    'Some models print `<think>` before they reason. You can hide it.',
  ]) {
    assert.deepEqual(extractInlineThinking(text), { cleanedText: text, thinkingText: '' });
  }
});
