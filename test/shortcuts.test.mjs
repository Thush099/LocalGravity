import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SHORTCUT_ACTIONS,
  assignBinding,
  bindingFor,
  comboFromEvent,
  findConflicts,
  formatCombo,
  isValidCombo,
  resolveBindings,
  sanitizeOverrides,
} from '../ui/lib/shortcuts.js';

const event = (key, mods = {}) => ({
  key,
  metaKey: !!mods.meta,
  ctrlKey: !!mods.ctrl,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});

test('comboFromEvent normalizes modifiers and keys into canonical combos', () => {
  assert.equal(comboFromEvent(event('k', { meta: true })), 'mod+k');
  assert.equal(comboFromEvent(event('E', { meta: true, shift: true })), 'mod+shift+e');
  assert.equal(comboFromEvent(event('Enter', { ctrl: true })), 'mod+enter');
  assert.equal(comboFromEvent(event(',', { meta: true })), 'mod+,');
  assert.equal(comboFromEvent(event('\\', { meta: true })), 'mod+\\');
});

test('comboFromEvent ignores bare modifier presses', () => {
  assert.equal(comboFromEvent(event('Meta', { meta: true })), null);
  assert.equal(comboFromEvent(event('Shift', { shift: true })), null);
  assert.equal(comboFromEvent(event('')), null);
});

test('isValidCombo accepts mod combos and rejects bare or malformed ones', () => {
  assert.ok(isValidCombo('mod+k'));
  assert.ok(isValidCombo('mod+shift+e'));
  assert.ok(isValidCombo('mod+,'));
  assert.equal(isValidCombo('e'), false, 'bare keys would hijack typing');
  assert.equal(isValidCombo('shift+e'), false);
  assert.equal(isValidCombo('mod+shift+mod+e'), false);
  assert.equal(isValidCombo('mod+'), false);
  assert.equal(isValidCombo('mod+ctrl+e'), false);
  assert.equal(isValidCombo(''), false);
  assert.equal(isValidCombo(null), false);
});

test('formatCombo renders macOS glyphs and never leaks raw combos', () => {
  assert.deepEqual(formatCombo('mod+k'), ['⌘', 'K']);
  assert.deepEqual(formatCombo('mod+shift+e'), ['⌘', '⇧', 'E']);
  assert.deepEqual(formatCombo('mod+enter'), ['⌘', '↵']);
  assert.deepEqual(formatCombo('mod+,'), ['⌘', ',']);
  assert.deepEqual(formatCombo('mod+bogus+key'), ['—']);
  assert.deepEqual(formatCombo(''), ['—']);
});

test('every default binding is valid and unique', () => {
  for (const action of SHORTCUT_ACTIONS) {
    assert.ok(isValidCombo(action.combo), `${action.id} has an invalid default combo`);
  }
  assert.deepEqual(findConflicts(resolveBindings({})), []);
});

test('resolveBindings honors overrides, unbinding, and ignores corrupt entries', () => {
  const bindings = resolveBindings({ palette: 'mod+p', sidebar: '' , bogus: 'mod+x', export: 'not-a-combo' });
  assert.equal(bindings.palette, 'mod+p');
  assert.equal(bindings.sidebar, '', 'empty override means deliberately unbound');
  assert.equal(bindings.export, 'mod+shift+e', 'malformed override falls back to the default');
  assert.equal('bogus' in bindings, false);
});

test('bindingFor finds the owning action and misses unbound combos', () => {
  const bindings = resolveBindings({ palette: 'mod+p' });
  assert.equal(bindingFor(bindings, 'mod+p'), 'palette');
  assert.equal(bindingFor(bindings, 'mod+k'), null);
});

test('findConflicts reports combos claimed by more than one action', () => {
  const bindings = resolveBindings({ sidebar: 'mod+k' });
  assert.deepEqual(findConflicts(bindings), [{ combo: 'mod+k', ids: ['palette', 'sidebar'] }]);
});

test('assignBinding steals the combo from whoever held it (macOS convention)', () => {
  const overrides = assignBinding({}, 'sidebar', 'mod+k');
  assert.equal(overrides.sidebar, 'mod+k');
  assert.equal(overrides.palette, '', 'the previous holder is left unbound');
  assert.deepEqual(findConflicts(resolveBindings(overrides)), []);
});

test('assignBinding ignores unknown actions and invalid combos', () => {
  assert.deepEqual(assignBinding({}, 'nope', 'mod+k'), {});
  assert.deepEqual(assignBinding({}, 'palette', 'e'), {});
  assert.deepEqual(assignBinding({}, 'palette', 'shift+mod+e'), {});
});

test('sanitizeOverrides drops unknown ids and malformed values', () => {
  assert.deepEqual(
    sanitizeOverrides({ palette: 'mod+p', sidebar: '', junk: 'mod+x', export: 42 }),
    { palette: 'mod+p', sidebar: '' }
  );
  assert.deepEqual(sanitizeOverrides('corrupt'), {});
  assert.deepEqual(sanitizeOverrides(undefined), {});
});
