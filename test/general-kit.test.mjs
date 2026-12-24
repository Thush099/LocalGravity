import test from 'node:test';
import assert from 'node:assert/strict';
import { selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

const picked = (userMessage) => selectToolsForTurn(TOOL_DEFINITIONS, { userMessage }).map((tool) => tool.function.name);

test('an order in unfamiliar words still gets a small general kit', () => {
  for (const order of ['get rid of the old installers I no longer need', 'please dig out the contract I signed last month', 'swap the names of these two folders', 'print the boarding pass']) {
    const tools = picked(order);
    assert.ok(tools.includes('run_command') && tools.includes('spotlight_search'), `${order}: ${tools.join(', ') || 'none'}`);
    assert.ok(tools.length <= 7, `${order}: ${tools.length} tools`);
  }
});

test('a question about your own things gets the kit too', () => {
  for (const question of ['what did I download yesterday', 'is my backup up to date', 'which of my essays did I finish last']) {
    assert.ok(picked(question).includes('spotlight_search'), question);
  }
  assert.ok(picked('what am I doing tomorrow').includes('list_schedule_items'));
});

test('a personal question may look in files but is never handed a command to run', () => {
  for (const question of ["what is my sister called?", "when is my sister's birthday, and what is she called?", 'what is my name', 'when is my MOT due', 'when does my passport expire', "what is my mum's address"]) {
    const tools = picked(question);
    assert.ok(tools.includes('spotlight_search') && tools.includes('read_file'), `${question}: ${tools.join(', ') || 'none'}`);
    assert.ok(!tools.includes('run_command'), `${question}: ${tools.join(', ')}`);
  }
  for (const question of ['what did I download yesterday', 'is my backup up to date', 'what is my node version', 'which apps did I install last week', 'what is on my external drive']) {
    assert.ok(picked(question).includes('run_command'), question);
  }
  assert.deepEqual(picked('which car do I drive'), [], 'driving is not a disk drive');
});

test('conversation stays free of tools', () => {
  for (const chat of ['why is the sky blue', 'what should I cook with eggs and spinach', 'I feel tired today', 'how do planes fly', 'show me how to tie a tie', 'thanks, that helps', 'get well soon wishes for a colleague', 'what are my rights as a tenant']) {
    assert.deepEqual(picked(chat), [], chat);
  }
});
