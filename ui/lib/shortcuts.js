/**
 * Global keyboard shortcut bindings: defaults, key-event normalization,
 * display formatting, and the assignment/conflict rules behind the
 * customization dialog. Kept framework-free so every rule can be unit
 * tested without a browser.
 *
 * A combo is a canonical string: modifiers first in the fixed order
 * `mod+shift+alt`, then the lowercase key (`mod+shift+e`, `mod+enter`).
 * `mod` is Cmd on macOS and Ctrl elsewhere, matching the app-wide handler.
 */

export const SHORTCUT_ACTIONS = [
  { id: 'palette', label: 'Open Command Palette', combo: 'mod+k' },
  { id: 'view-dashboard', label: 'Go to Dashboard', combo: 'mod+1' },
  { id: 'view-agent', label: 'Go to Agent', combo: 'mod+2' },
  { id: 'view-monitor', label: 'Go to System Monitor', combo: 'mod+3' },
  { id: 'view-schedule', label: 'Go to Timetable', combo: 'mod+4' },
  { id: 'view-skills', label: 'Go to Skills & Knowledge', combo: 'mod+5' },
  { id: 'view-automations', label: 'Go to Automations', combo: 'mod+6' },
  { id: 'settings', label: 'Go to Models & Settings', combo: 'mod+,' },
  { id: 'sidebar', label: 'Toggle sidebar', combo: 'mod+\\' },
  { id: 'send', label: 'Send message', combo: 'mod+enter' },
  { id: 'export', label: 'Export conversation', combo: 'mod+shift+e' },
  { id: 'shortcuts', label: 'Show keyboard shortcuts', combo: 'mod+/' },
];

const MODIFIER_KEYS = new Set(['meta', 'control', 'shift', 'alt', 'altgraph', 'capslock', 'fn']);
const COMBO_MODIFIERS = ['mod', 'shift', 'alt'];
const GLYPHS = { mod: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃' };
const KEY_GLYPHS = { enter: '↵', escape: 'Esc', arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→' };

/**
 * Normalize a keyboard event into a canonical combo (`mod+shift+e`), or null
 * when the event carries no bindable key (a bare modifier press).
 */
export function comboFromEvent(event) {
  const key = String(event.key || '').toLowerCase();
  if (!key || MODIFIER_KEYS.has(key)) return null;
  const parts = [];
  if (event.metaKey || event.ctrlKey) parts.push('mod');
  if (event.shiftKey) parts.push('shift');
  if (event.altKey) parts.push('alt');
  parts.push(key);
  return parts.join('+');
}

/**
 * Whether a combo names a real key with a canonical modifier order — the only
 * shape accepted from user recording or saved overrides. `mod` is required:
 * binding a bare key would hijack ordinary typing.
 */
export function isValidCombo(combo) {
  if (typeof combo !== 'string' || !combo) return false;
  const parts = combo.split('+');
  const key = parts[parts.length - 1];
  if (!key || MODIFIER_KEYS.has(key) || COMBO_MODIFIERS.includes(key) || key === 'ctrl') return false;
  const modifiers = parts.slice(0, -1);
  if (!modifiers.includes('mod')) return false;
  if (modifiers.some((m) => !COMBO_MODIFIERS.includes(m))) return false;
  return modifiers.join('+') === [...COMBO_MODIFIERS.filter((m) => modifiers.includes(m))].join('+');
}

/**
 * Display glyphs for a combo (`mod+shift+e` → `['⌘', '⇧', 'E']`). An invalid
 * or empty combo formats as an unbound placeholder so the UI never renders
 * raw combo strings.
 */
export function formatCombo(combo) {
  if (!isValidCombo(combo)) return ['—'];
  const parts = combo.split('+');
  const glyphs = parts.slice(0, -1).map((m) => GLYPHS[m] || m);
  const key = parts[parts.length - 1];
  glyphs.push(KEY_GLYPHS[key] || key.toUpperCase());
  return glyphs;
}

/**
 * Merge saved overrides over the defaults. An empty-string override means
 * "deliberately unbound"; anything malformed (unknown id, bad combo) is
 * ignored in favour of the default so a corrupt store can never blank the
 * user's shortcuts.
 */
export function resolveBindings(overrides) {
  const out = {};
  for (const action of SHORTCUT_ACTIONS) {
    const override = overrides?.[action.id];
    if (override === '') out[action.id] = '';
    else if (isValidCombo(override)) out[action.id] = override;
    else out[action.id] = action.combo;
  }
  return out;
}

/** The action id bound to `combo`, or null when nothing (or only later actions) is. */
export function bindingFor(bindings, combo) {
  for (const action of SHORTCUT_ACTIONS) {
    if (bindings[action.id] === combo) return action.id;
  }
  return null;
}

/**
 * Every combo bound to more than one action. The editor assigns by stealing,
 * so an empty list is the steady state — this guards persistence round-trips.
 */
export function findConflicts(bindings) {
  const byCombo = new Map();
  for (const action of SHORTCUT_ACTIONS) {
    const combo = bindings[action.id];
    if (!combo) continue;
    if (!byCombo.has(combo)) byCombo.set(combo, []);
    byCombo.get(combo).push(action.id);
  }
  return [...byCombo.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([combo, ids]) => ({ combo, ids }));
}

/**
 * Assign `combo` to one action, stealing it from any other action that held
 * it (the macOS convention). Unknown actions and invalid combos are ignored;
 * the returned object only ever contains known action ids, so it is safe to
 * serialize as-is.
 */
export function assignBinding(overrides, actionId, combo) {
  const clean = sanitizeOverrides(overrides);
  if (!SHORTCUT_ACTIONS.some((action) => action.id === actionId) || !isValidCombo(combo)) {
    return clean;
  }
  const resolved = resolveBindings(clean);
  const out = { ...clean };
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id !== actionId && resolved[action.id] === combo) out[action.id] = '';
  }
  out[actionId] = combo;
  return out;
}

/** Drop unknown ids and malformed combos so only trustworthy overrides survive. */
export function sanitizeOverrides(overrides) {
  const out = {};
  if (overrides && typeof overrides === 'object') {
    for (const action of SHORTCUT_ACTIONS) {
      const value = overrides[action.id];
      if (value === '' || isValidCombo(value)) out[action.id] = value;
    }
  }
  return out;
}
