import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const styles = fs.readFileSync(path.join(root, 'ui', 'styles.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'ui', 'app.js'), 'utf8');

/** The theme ids the theme switcher cycles through (everything except 'auto'). */
function offeredThemes() {
  const match = app.match(/const themes = \['auto'[^\]]*\]/);
  assert.ok(match, 'cycleTheme must declare its theme list');
  return match[0]
    .slice('const themes = '.length)
    .replace(/[[\]]/g, '')
    .split(',')
    .map((s) => s.trim().replace(/'/g, ''))
    .filter((t) => t && t !== 'auto');
}

/** The css block defining a theme's palette ('dark' lives in :root). */
function paletteBlock(theme) {
  const marker = theme === 'dark' ? ':root {' : `html[data-theme="${theme}"] {`;
  const start = styles.indexOf(marker);
  if (start === -1) return null;
  const block = styles.slice(start + marker.length);
  return block.slice(0, block.indexOf('}'));
}

test('every cycled theme has a css palette block', () => {
  for (const theme of offeredThemes()) {
    assert.ok(paletteBlock(theme), `styles.css is missing the ${theme} palette`);
  }
});

/** The theme ids the theme popover offers (from the THEME_OPTIONS table). */
function optionIds() {
  const start = app.indexOf('const THEME_OPTIONS');
  assert.ok(start !== -1, 'app.js must declare THEME_OPTIONS');
  const block = app.slice(start, app.indexOf('];', start));
  return [...block.matchAll(/id: '([a-z]+)'/g)].map((m) => m[1]);
}

test('every cycled theme has a display label and a palette command', () => {
  const themes = offeredThemes();
  for (const theme of themes) {
    assert.ok(optionIds().includes(theme), `THEME_OPTIONS is missing a label for ${theme}`);
    assert.ok(
      app.includes(`applyTheme('${theme}', true)`),
      `the command palette is missing a direct switch to ${theme}`
    );
  }
});

test('the theme popover offers every cycled theme exactly once', () => {
  const themes = offeredThemes();
  assert.deepEqual(
    [...optionIds()].sort(),
    [...themes, 'auto'].sort(),
    'THEME_OPTIONS must mirror the cycle list (plus auto)'
  );
});

test('the css palettes define the full accent and signal surface', () => {
  const required = [
    '--bg-canvas',
    '--bg-surface',
    '--text-primary',
    '--accent',
    '--accent-hover',
    '--btn-accent-bg',
    '--signal-green',
    '--signal-amber',
    '--signal-red',
  ];
  for (const theme of offeredThemes()) {
    const palette = paletteBlock(theme) ?? '';
    for (const token of required) {
      assert.ok(palette.includes(`${token}:`), `${theme} palette is missing ${token}`);
    }
  }
});
