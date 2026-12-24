import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKSPACE_TAB_LIMIT,
  addWorkspaceTab,
  normalizeTabPath,
  parseWorkspaceTabs,
  removeWorkspaceTab,
  workspaceTabLabel,
} from '../ui/lib/workspace-tabs.js';

test('normalizeTabPath trims, drops trailing slashes, and never invents a path', () => {
  assert.equal(normalizeTabPath('  /Users/you/Projects/lattice/  '), '/Users/you/Projects/lattice');
  assert.equal(normalizeTabPath('/Users/you/Projects/lattice///'), '/Users/you/Projects/lattice');
  assert.equal(normalizeTabPath('/'), '/');
  assert.equal(normalizeTabPath(''), '');
  assert.equal(normalizeTabPath(null), '');
});

test('workspaceTabLabel shows the folder name, ~ for home, and / for root', () => {
  assert.equal(workspaceTabLabel('/Users/you/Projects/LocalGravity'), 'LocalGravity');
  assert.equal(workspaceTabLabel('/Users/you/Projects/lattice/'), 'lattice');
  assert.equal(workspaceTabLabel(''), '~');
  assert.equal(workspaceTabLabel(null), '~');
  assert.equal(workspaceTabLabel('/'), '/');
});

test('addWorkspaceTab keeps tabs most-recent-first and dedupes by folder', () => {
  let tabs = addWorkspaceTab([], '/Users/you/Projects/lattice');
  tabs = addWorkspaceTab(tabs, '/Users/you/Projects/LocalGravity');
  tabs = addWorkspaceTab(tabs, '/Users/you/Projects/lattice/');
  assert.deepEqual(tabs, ['/Users/you/Projects/lattice', '/Users/you/Projects/LocalGravity']);
});

test('addWorkspaceTab caps the strip and drops the least recently used folder', () => {
  let tabs = [];
  for (let i = 0; i < WORKSPACE_TAB_LIMIT + 3; i++) tabs = addWorkspaceTab(tabs, `/proj/${i}`);
  assert.equal(tabs.length, WORKSPACE_TAB_LIMIT);
  assert.equal(tabs[0], `/proj/${WORKSPACE_TAB_LIMIT + 2}`, 'newest tab leads');
  assert.ok(!tabs.includes('/proj/0'), 'oldest tabs fall off the strip');
});

test('addWorkspaceTab ignores blank folder paths', () => {
  assert.deepEqual(addWorkspaceTab(['/proj/a'], '   '), ['/proj/a']);
  assert.deepEqual(addWorkspaceTab(['/proj/a'], ''), ['/proj/a']);
});

test('removeWorkspaceTab forgets one folder and keeps the rest in order', () => {
  const tabs = ['/proj/a', '/proj/b', '/proj/c'];
  assert.deepEqual(removeWorkspaceTab(tabs, '/proj/b'), ['/proj/a', '/proj/c']);
  assert.deepEqual(removeWorkspaceTab(tabs, '/proj/missing'), tabs);
});

test('parseWorkspaceTabs restores stored tabs through every corrupt shape', () => {
  assert.deepEqual(parseWorkspaceTabs('["/proj/a","/proj/a","/proj/b"]'), ['/proj/a', '/proj/b']);
  assert.deepEqual(parseWorkspaceTabs(['/proj/a/']), ['/proj/a']);
  assert.deepEqual(parseWorkspaceTabs('not json'), []);
  assert.deepEqual(parseWorkspaceTabs('{"a":1}'), []);
  assert.deepEqual(parseWorkspaceTabs(null), []);
  assert.deepEqual(parseWorkspaceTabs(['', '   ', 42, null]), []);
  const tooMany = JSON.stringify(Array.from({ length: WORKSPACE_TAB_LIMIT + 5 }, (_, i) => `/p/${i}`));
  assert.equal(parseWorkspaceTabs(tooMany).length, WORKSPACE_TAB_LIMIT);
});
