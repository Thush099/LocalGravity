import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeToolCall, generateToolPreview } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

async function workspace(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-files-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const ctx = { cwd, paths: getRuntimePaths(path.join(cwd, '.home')) };
  return {
    cwd,
    file: (name) => path.join(cwd, name),
    put: (name, data) => fs.writeFile(path.join(cwd, name), data),
    get: (name) => fs.readFile(path.join(cwd, name), 'utf8'),
    run: (name, args) => executeToolCall({ name, args }, ctx),
  };
}

test('write_file without content leaves the file alone and says what is missing', async (t) => {
  const { put, get, run } = await workspace(t);
  await put('keep.txt', 'important');
  for (const args of [{ path: 'keep.txt' }, { path: 'keep.txt', content: null }]) {
    const result = await run('write_file', args);
    assert.equal(result.ok, false);
    assert.match(result.output, /content/);
    assert.equal(await get('keep.txt'), 'important');
  }
  // An empty file is still possible when it is asked for.
  assert.equal((await run('write_file', { path: 'blank.txt', content: '' })).ok, true);
  assert.equal(await get('blank.txt'), '');
});

test('write_file saves an object as JSON rather than as "[object Object]"', async (t) => {
  const { get, run } = await workspace(t);
  assert.equal((await run('write_file', { path: 'a.json', content: { name: 'x', list: [1] } })).ok, true);
  assert.deepEqual(JSON.parse(await get('a.json')), { name: 'x', list: [1] });
});

test('overwrite sent as the text "false" does not overwrite', async (t) => {
  const { put, get, run } = await workspace(t);
  await put('a.txt', 'A');
  await put('b.txt', 'B');
  for (const overwrite of ['false', 'False', '0', 0, false]) {
    assert.equal((await run('write_file', { path: 'b.txt', content: 'new', overwrite })).ok, false, `write ${overwrite}`);
    assert.equal((await run('move_file', { source: 'a.txt', destination: 'b.txt', overwrite })).ok, false, `move ${overwrite}`);
    const batch = await run('move_file', { moves: [{ source: 'a.txt', destination: 'b.txt', overwrite }, { source: 'none', destination: 'c' }] });
    assert.equal(batch.ok, false, `batch ${overwrite}`);
  }
  assert.equal(await get('a.txt'), 'A');
  assert.equal(await get('b.txt'), 'B');
  assert.equal((await run('move_file', { source: 'a.txt', destination: 'b.txt', overwrite: 'true' })).ok, true);
  assert.equal(await get('b.txt'), 'A');
});

test('edit_file refuses a file that is not UTF-8 instead of damaging the rest of it', async (t) => {
  const { file, put, run } = await workspace(t);
  const latin1 = Buffer.from('caf\xe9\nx=1\n', 'latin1');
  await put('latin.txt', latin1);
  const result = await run('edit_file', { path: 'latin.txt', target: 'x=1', replacement: 'x=2' });
  assert.equal(result.ok, false);
  assert.match(result.output, /UTF-8/);
  assert.deepEqual(await fs.readFile(file('latin.txt')), latin1);
  // Accents and emoji in a UTF-8 file are fine.
  await put('utf8.txt', 'café 🎉\nx=1\n');
  assert.equal((await run('edit_file', { path: 'utf8.txt', target: 'x=1', replacement: 'x=2' })).ok, true);
  assert.equal(await fs.readFile(file('utf8.txt'), 'utf8'), 'café 🎉\nx=2\n');
});

test('edit_file keeps Windows line endings', async (t) => {
  const { put, get, run } = await workspace(t);
  await put('a.txt', 'one\r\ntwo\r\nthree\r\n');
  assert.equal((await run('edit_file', { path: 'a.txt', target: 'one\ntwo', replacement: '1\n2' })).ok, true);
  assert.equal(await get('a.txt'), '1\r\n2\r\nthree\r\n');
  assert.equal((await run('edit_file', { path: 'a.txt', target: 'three', replacement: 'three\nfour' })).ok, true);
  assert.equal(await get('a.txt'), '1\r\n2\r\nthree\r\nfour\r\n');
  // A file that already mixes endings keeps every line it had.
  await put('mixed.txt', 'one\r\ntwo\nthree\r\n');
  assert.equal((await run('edit_file', { path: 'mixed.txt', target: 'two', replacement: '2' })).ok, true);
  assert.equal(await get('mixed.txt'), 'one\r\n2\nthree\r\n');
});

test('edit_file matches loosely only in one place, and keeps the indentation there', async (t) => {
  const { put, get, run } = await workspace(t);
  const twice = 'def a():\n    x = 1\n    return x\n\ndef b():\n        x = 1\n        return x\n';
  await put('a.py', twice);
  const ambiguous = await run('edit_file', { path: 'a.py', target: '  x = 1\n  return x', replacement: '  x = 2\n  return x' });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /2 places/);
  assert.equal(await get('a.py'), twice);

  await put('b.py', 'def a():\n    if y:\n        x = 1\n    return x\n');
  // The model dropped the outer indentation; its own inner indentation is kept.
  assert.equal((await run('edit_file', { path: 'b.py', target: 'if y:\n    x = 1\n', replacement: 'if z:\n    x = 2\n\n    w = 3\n' })).ok, true);
  assert.equal(await get('b.py'), 'def a():\n    if z:\n        x = 2\n\n        w = 3\n    return x\n');
  // Tabs in the file, spaces from the model.
  await put('c.py', 'if y:\n\tif z:\n\t\tx = 1\n');
  assert.equal((await run('edit_file', { path: 'c.py', target: '    if z:\n        x = 1', replacement: '    if z:\n        x = 2' })).ok, true);
  assert.equal(await get('c.py'), 'if y:\n\tif z:\n\t\tx = 2\n');
  // Flattened indentation cannot be put back safely, so show the real lines instead.
  await put('d.py', 'def a():\n    x = 1\n');
  const flat = await run('edit_file', { path: 'd.py', target: 'def a():\nx = 1', replacement: 'def a():\nx = 2' });
  assert.equal(flat.ok, false);
  assert.match(flat.output, /indentation[\s\S]*2: {5}x = 1/);
  // A replacement that already has the file's indentation is not indented twice.
  assert.equal((await run('edit_file', { path: 'b.py', target: 'return x \n', replacement: '    return w\n' })).ok, true);
  assert.match(await get('b.py'), /^ {4}return w$/m);
});

test('the edit preview shows the edit that would be made', async (t) => {
  const { cwd, put } = await workspace(t);
  await put('a.py', 'def a():\n    x = 1\n');
  const preview = (args) => generateToolPreview({ name: 'edit_file', args: { path: 'a.py', ...args } }, { cwd });
  assert.match(await preview({ target: 'x = 1 ', replacement: 'x = 2' }), /^\+ {4}x = 2$/m);
  assert.match(await preview({ target: 'missing', replacement: 'x' }), /not found/i);
  // Overwriting a file shows what would be lost, and an object shows as the JSON it becomes.
  const write = (content) => generateToolPreview({ name: 'write_file', args: { path: 'a.py', content } }, { cwd });
  assert.match(await write('new'), /^-def a\(\):$/m);
  assert.match(await write({ a: 1 }), /^\+ {2}"a": 1$/m);
});
