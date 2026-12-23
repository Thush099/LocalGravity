import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateToolSafety, executeToolCall, generateToolPreview } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

async function workspace(t) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-undo-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const paths = getRuntimePaths(path.join(cwd, '.home'));
  return {
    cwd,
    paths,
    kept: path.join(paths.root, 'replaced-files'),
    put: async (name, text = name) => {
      await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
      await fs.writeFile(path.join(cwd, name), text);
    },
    get: (name) => fs.readFile(path.join(cwd, name), 'utf8').catch(() => null),
    names: async (name = '.') => (await fs.readdir(path.join(cwd, name))).filter((entry) => entry !== '.home').sort(),
    move: (source, destination, more = {}) => executeToolCall({ name: 'move_file', args: { source, destination, ...more } }, { cwd, paths }),
    undo: (args = {}) => executeToolCall({ name: 'undo_file_moves', args }, { cwd, paths }),
  };
}

test('a file moved to a folder keeps its name inside it', async (t) => {
  const { put, get, move } = await workspace(t);
  await put('a.pdf');
  await put('b.pdf');
  await put('c.pdf');
  // A trailing slash means a folder, even one that does not exist yet.
  assert.equal((await move('a.pdf', 'Sorted/Invoices/')).ok, true);
  assert.equal(await get('Sorted/Invoices/a.pdf'), 'a.pdf');
  // An existing folder works with and without the slash, and overwrite never replaces it.
  assert.equal((await move('b.pdf', 'Sorted/Invoices', { overwrite: true })).ok, true);
  const last = await move('c.pdf', 'Sorted/Invoices/');
  assert.match(last.output, /Invoices\/c\.pdf/);
  assert.equal(await get('Sorted/Invoices/b.pdf'), 'b.pdf');
  assert.equal(await get('Sorted/Invoices/c.pdf'), 'c.pdf');
});

test('a folder moves into another folder, is renamed, and never merges by surprise', async (t) => {
  const { put, get, move, names } = await workspace(t);
  await put('Album/1.png');
  await put('Media/x.txt');
  assert.equal((await move('Album', 'Media')).ok, true);
  assert.equal(await get('Media/Album/1.png'), 'Album/1.png');
  // The same name at the destination is a clash, not Album/Album.
  await put('Album/2.png');
  const clash = await move('Album', 'Media/Album');
  assert.equal(clash.ok, false);
  assert.doesNotMatch(clash.output, /overwrite/);
  assert.deepEqual(await names('Media/Album'), ['1.png']);
  // To a path that does not exist, a folder is renamed, with or without a slash.
  assert.equal((await move('Album', 'Archive/Album/')).ok, true);
  assert.equal(await get('Archive/Album/2.png'), 'Album/2.png');
  // Changing only the case of a folder is a rename too.
  assert.equal((await move('Archive', 'archive')).ok, true);
  assert.ok((await names()).includes('archive'));
});

test('a clash says how to continue', async (t) => {
  const { put, get, move } = await workspace(t);
  await put('a.txt');
  await put('b.txt');
  const clash = await move('a.txt', 'b.txt');
  assert.equal(clash.ok, false);
  assert.match(clash.output, /already exists.*overwrite: true/);
  assert.equal(await get('b.txt'), 'b.txt');
});

test('approvals and previews name the place a file really lands', async (t) => {
  const { cwd, put } = await workspace(t);
  await put('a.pdf');
  await put('Existing/x');
  for (const destination of ['Existing', 'New/']) {
    const call = { name: 'move_file', args: { source: 'a.pdf', destination } };
    const landed = path.join(cwd, destination, 'a.pdf');
    assert.ok(evaluateToolSafety(call, { safetyMode: 'ask', cwd }).reason.endsWith(landed));
    assert.ok((await generateToolPreview(call, { cwd })).endsWith(landed));
  }
});

test('moving into a folder cannot slip past the rule for files that run later', async (t) => {
  const { cwd, put } = await workspace(t);
  const previous = process.env.HOME;
  process.env.HOME = path.join(cwd, 'home');
  t.after(() => (process.env.HOME = previous));
  await put('home/Library/x');
  await put('.zshrc');
  await put('LaunchAgents/a.plist');
  await put('pack/readme.md');
  await fs.symlink(path.join(cwd, 'home'), path.join(cwd, 'link'));
  await fs.symlink(path.join(cwd, 'home'), path.join(cwd, 'pack', 'link'));
  for (const args of [
    { source: '.zshrc', destination: '~' },
    { source: '.zshrc', destination: '~/' },
    { source: '.zshrc', destination: 'link' },
    { source: 'LaunchAgents', destination: '~/Library' },
    // The first move puts a link in place that the second one goes through.
    { moves: [{ source: 'link', destination: 'out' }, { source: '.zshrc', destination: 'out/.zshrc' }] },
    { moves: [{ source: 'pack', destination: 'out' }, { source: '.zshrc', destination: 'out/link/.zshrc' }] },
  ]) {
    assert.equal(evaluateToolSafety({ name: 'move_file', args }, { safetyMode: 'auto', cwd }).decision, 'ask', JSON.stringify(args));
  }
  // A later move lands where it was approved, even once an earlier one made a folder there.
  const paths = getRuntimePaths(path.join(cwd, '.home'));
  const args = { moves: [{ source: 'link', destination: 'out' }, { source: '.zshrc', destination: 'out' }] };
  const result = await executeToolCall({ name: 'move_file', args }, { cwd, paths });
  assert.equal(result.failures.length, 1);
  assert.deepEqual(await fs.readdir(path.join(cwd, 'home')), ['Library']);
});

test('undo brings back a file that a move replaced', async (t) => {
  const { cwd, kept, put, get, move, undo } = await workspace(t);
  await put('new.txt');
  await put('old.txt');
  await fs.chmod(path.join(cwd, 'old.txt'), 0o640);
  assert.equal((await move('new.txt', 'old.txt', { overwrite: true })).ok, true);
  assert.equal(await get('old.txt'), 'new.txt');
  assert.equal((await fs.stat(kept)).mode & 0o777, 0o700);

  const undone = await undo();
  assert.match(undone.output, /Undid 1 move/);
  assert.equal(await get('new.txt'), 'new.txt');
  assert.equal(await get('old.txt'), 'old.txt');
  assert.equal((await fs.stat(path.join(cwd, 'old.txt'))).mode & 0o777, 0o640);
  assert.deepEqual(await fs.readdir(kept), []);

  // A whole batch comes back too, and a link comes back as a link.
  await fs.symlink('old.txt', path.join(cwd, 'link.txt'));
  await put('x.txt');
  const moves = [{ source: 'x.txt', destination: 'old.txt' }, { source: 'new.txt', destination: 'link.txt' }];
  assert.equal((await move(undefined, undefined, { moves, overwrite: true })).moved.length, 2);
  await undo();
  assert.equal(await get('old.txt'), 'old.txt');
  assert.equal(await get('x.txt'), 'x.txt');
  assert.equal(await fs.readlink(path.join(cwd, 'link.txt')), 'old.txt');
});

test('replaced files are kept within a limit, and undo says when one is gone', async (t) => {
  const { cwd, kept, put, get, move, undo } = await workspace(t);
  await fs.mkdir(kept, { recursive: true });
  for (let i = 0; i < 60; i++) await fs.writeFile(path.join(kept, `${1700000000000 + i}-old`), 'x');
  await put('a.txt');
  await put('b.txt');
  await move('a.txt', 'b.txt', { overwrite: true });
  const names = (await fs.readdir(kept)).sort();
  assert.equal(names.length, 50);
  assert.equal(await fs.readFile(path.join(kept, names.at(-1)), 'utf8'), 'b.txt');

  await fs.rm(kept, { recursive: true });
  const undone = await undo();
  assert.match(undone.output, /no longer kept/);
  assert.equal(await get('a.txt'), 'a.txt');

  // Too large to keep: the move still happens, and says so.
  await fs.truncate(path.join(cwd, 'a.txt'), 0);
  await put('big.bin', '');
  await fs.truncate(path.join(cwd, 'big.bin'), 600 * 1024 * 1024);
  const big = await move('a.txt', 'big.bin', { overwrite: true });
  assert.equal(big.ok, true);
  assert.match(big.output, /too large to keep/);
});

test('a failed move leaves no copy behind, and kept files count as private', async (t) => {
  const { cwd, paths, kept, put, move } = await workspace(t);
  await put('locked/a.txt');
  await put('b.txt');
  await fs.chmod(path.join(cwd, 'locked'), 0o555);
  const failed = await move('locked/a.txt', 'b.txt', { overwrite: true });
  await fs.chmod(path.join(cwd, 'locked'), 0o755);
  assert.equal(failed.ok, false);
  assert.deepEqual(await fs.readdir(kept), []);
  const read = { name: 'read_file', args: { path: path.join(kept, '1-x') } };
  assert.equal(evaluateToolSafety(read, { safetyMode: 'auto', cwd, skillsDir: paths.skillsDir }).decision, 'ask');
});

test('undo reverses a rename that only changed the case', async (t) => {
  const { put, move, undo, names } = await workspace(t);
  await put('Photo.JPG');
  assert.equal((await move('Photo.JPG', 'photo.jpg')).ok, true);
  assert.deepEqual(await names(), ['photo.jpg']);
  assert.match((await undo()).output, /Undid 1 move/);
  assert.deepEqual(await names(), ['Photo.JPG']);
});

test('the undo approval says how much would be undone', () => {
  const reason = (args) => evaluateToolSafety({ name: 'undo_file_moves', args }, { safetyMode: 'ask' }).reason;
  assert.match(reason({}), /every file/);
  assert.match(reason({ count: 3 }), /3 recent/);
});
