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

// ---- Contrast (WCAG AA: 4.5:1 for text) ----

const declarations = (block) =>
  Object.fromEntries([...block.matchAll(/^\s*([\w-]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2].trim()]));

/** A theme's tokens as the browser sees them: its own on top of the :root defaults. */
const tokensFor = (theme) => ({ ...declarations(paletteBlock('dark')), ...declarations(paletteBlock(theme)) });

/** A token's color as [r, g, b], following var() references. */
function colorOf(tokens, name) {
  const value = tokens[name] ?? '';
  const reference = value.match(/^var\((--[\w-]+)\)$/);
  if (reference) return colorOf(tokens, reference[1]);
  assert.match(value, /^#[0-9a-f]{6}$/i, `${name} must be a plain color`);
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
}
const mix = (top, bottom, share) => top.map((v, i) => v * share + bottom[i] * (1 - share));
const luminance = (color) => {
  const [r, g, b] = color.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

test('text colors stay readable on every surface of every theme', () => {
  const failures = [];
  for (const theme of offeredThemes()) {
    const tokens = tokensFor(theme);
    const check = (label, text, background) => {
      const ratio = contrast(text, background);
      if (ratio < 4.5) failures.push(`${theme}: ${label} is ${ratio.toFixed(2)}`);
    };
    for (const surfaceName of ['--bg-canvas', '--bg-sidebar', '--bg-surface', '--bg-elevated']) {
      const surface = colorOf(tokens, surfaceName);
      for (const name of ['--text-primary', '--text-secondary', '--text-muted', '--accent-2']) {
        check(`${name} on ${surfaceName}`, colorOf(tokens, name), surface);
      }
      // Badges, pills and warnings put colored text on a tint of the same color.
      for (const [textName, fillName] of [
        ['--accent-text', '--accent'],
        ['--green-text', '--signal-green'],
        ['--amber-text', '--signal-amber'],
        ['--red-text', '--signal-red'],
      ]) {
        const text = colorOf(tokens, textName);
        check(`${textName} on ${surfaceName}`, text, surface);
        check(`${textName} on its tint over ${surfaceName}`, text, mix(colorOf(tokens, fillName), surface, 0.16));
      }
    }
    const white = [255, 255, 255];
    const button = colorOf(tokens, '--btn-accent-bg');
    const sheen = Number(styles.match(/color-mix\(in srgb, #ffffff (\d+)%, var\(--btn-accent-bg\)\)/)[1]) / 100;
    check('white on the primary button', white, mix(white, button, sheen));
    const stop = Number(styles.match(/color-mix\(in srgb, var\(--signal-red\) (\d+)%, #000000\)/)?.[1] ?? 100) / 100;
    check('white on the stop button', white, mix(colorOf(tokens, '--signal-red'), [0, 0, 0], stop));
  }
  assert.deepEqual(failures, []);
});

test('colored text uses the readable text tokens, not the fill colors', () => {
  const raw = [...styles.matchAll(/[{;]\s*color: (?:#(?!fff)[0-9a-f]+|var\(--(?:accent|signal-\w+)\));/g)].map((m) => m[0].slice(1).trim());
  assert.deepEqual(raw, []);
});

test('native controls follow the theme, and automatic light never leaks into a chosen one', () => {
  const automatic = styles.match(/@media \(prefers-color-scheme: light\) \{\s*(html[^{]*) \{([^}]*)\}/);
  assert.equal(automatic[1], 'html:not([data-theme])');
  assert.deepEqual(declarations(automatic[2]), declarations(paletteBlock('light')), 'both light palettes must match');
  assert.equal(tokensFor('light')['color-scheme'], 'light');
  assert.equal(tokensFor('dark')['color-scheme'], 'dark');
});

test('no text is set smaller than 11px', () => {
  const small = [...styles.matchAll(/font-size: ([\d.]+)px/g)].map((m) => Number(m[1])).filter((size) => size < 11);
  assert.deepEqual(small, []);
});

test('every css variable and animation in use is defined', () => {
  const lib = path.join(root, 'ui', 'lib');
  const sources = [app, ...fs.readdirSync(lib).map((file) => fs.readFileSync(path.join(lib, file), 'utf8'))].join('\n');
  const used = new Set([...(styles + sources).matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
  // Some are set per element from script: style="--tone: ..." or setProperty('--x', ...).
  const undefinedVariables = [...used].filter((name) => !new RegExp(`${name}['"]?\\s*[:,]`).test(styles.replace(/var\([^)]*/g, '') + sources.replace(/var\([^)]*/g, '')));
  assert.deepEqual(undefinedVariables, []);
  const animations = [...styles.matchAll(/animation: ([\w-]+)/g)].map((m) => m[1]).filter((name) => name !== 'none');
  assert.deepEqual(animations.filter((name) => !styles.includes(`@keyframes ${name} {`)), []);
});

test('reduced motion stops every endless animation', () => {
  const reduced = [...styles.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)];
  const endless = [...styles.matchAll(/\n([^\n{}]+) \{[^{}]*animation: [^;]*infinite/g)];
  assert.ok(endless.length > 3, 'the scan should find the pulsing dots');
  // Equal selectors: the later rule wins, so the reduced one has to come after the animation.
  const stopped = ({ 1: selector, index }) => reduced.some((block) => block.index > index && block[1].includes(selector.trim()));
  assert.deepEqual(endless.filter((rule) => !stopped(rule)).map((rule) => rule[1].trim()), []);
});
