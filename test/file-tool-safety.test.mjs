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
