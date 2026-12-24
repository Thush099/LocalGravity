import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { executeToolCall, TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

const execFileAsync = promisify(execFile);

test('registry tools perform fs ops, shell execution, skill/knowledge management, and media inspection cleanly', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-tools-'));
  const workDir = path.join(tmpRoot, 'work');
  const runtimeHome = path.join(tmpRoot, 'home');
  await fs.mkdir(workDir, { recursive: true });
  const paths = getRuntimePaths(runtimeHome);
  const ctx = { paths, cwd: workDir };

  assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === 'inspect_media'));
  assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === 'save_knowledge'));

  const written = await executeToolCall(
    { name: 'write_file', args: { path: path.join(workDir, 'hello.txt'), content: 'line1\nline2\nline3\n' } },
    ctx
  );
  assert.equal(written.ok, true);

  const edited = await executeToolCall(
    { name: 'edit_file', args: { path: path.join(workDir, 'hello.txt'), target: 'line2', replacement: 'line-$&-two-$$-$1' } },
    ctx
  );
  assert.equal(edited.ok, true);
  assert.match(edited.diff, /-line2/);
  assert.match(edited.diff, /\+line-\$&-two-\$\$-\$1/);

  const readRes = await executeToolCall(
    { name: 'read_file', args: { path: path.join(workDir, 'hello.txt'), start_line: 2, end_line: 3 } },
    ctx
  );
  assert.match(readRes.output, /2: line-\$&-two-\$\$-\$1/);

  const listed = await executeToolCall({ name: 'list_dir', args: { path: workDir } }, ctx);
  assert.match(listed.output, /hello\.txt/);

  const searched = await executeToolCall({ name: 'search_files', args: { root: workDir, query: 'line-$&-two' } }, ctx);
  assert.match(searched.output, /hello\.txt:2:/);

  const cmdRes = await executeToolCall(
    { name: 'run_command', args: { command: 'echo "ok-tool"', cwd: workDir } },
    ctx
  );
  assert.equal(cmdRes.ok, true);
  assert.match(cmdRes.output, /ok-tool/);

  await executeToolCall(
    {
      name: 'save_skill',
      args: {
        name: 'sample-skill',
        description: 'Sample workflow',
        triggers: ['sample'],
        content: '# Steps',
        extra_files: { 'scripts/helper.py': 'print("skill-script-ok")' },
      },
    },
    ctx
  );
  const skillRead = await executeToolCall({ name: 'read_skill', args: { name: 'sample-skill' } }, ctx);
  assert.match(skillRead.output, /# Steps/);
  const helperBody = await fs.readFile(path.join(runtimeHome, 'skills/sample-skill/scripts/helper.py'), 'utf8');
  assert.match(helperBody, /skill-script-ok/);

  // Whitespace-tolerant fuzzy edit_file recovery
  const fuzzyEdited = await executeToolCall(
    { name: 'edit_file', args: { file_path: path.join(workDir, 'hello.txt'), old_text: '  line3', new_text: 'line3-updated' } },
    ctx
  );
  assert.equal(fuzzyEdited.ok, true);

  // self_improve tool records mistake prevention rule and optional skill
  const selfImp = await executeToolCall(
    {
      name: 'self_improve',
      args: {
        mistake: 'Used wrong ffmpeg flag -vf scale=0:0',
        fix: 'Use -vf scale=1080:-2 for even height encoding',
        skill_name: 'ffmpeg-safe-scale',
        skill_content: '# Safe Scale\nAlways use -2 for aspect ratio.',
      },
    },
    ctx
  );
  assert.equal(selfImp.ok, true);
  assert.match(selfImp.output, /LEARNED_FIXES/);
  assert.match(selfImp.output, /ffmpeg-safe-scale/);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('<html><body><h1>Docs Title</h1><p>Use concise scripts.</p></body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  try {
    const fetched = await executeToolCall(
      { name: 'fetch_url', args: { url: 'https://example.com/docs' } },
      { ...ctx, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
    );
    assert.equal(fetched.ok, true);
    assert.match(fetched.output, /Docs Title/);
    assert.match(fetched.output, /Use concise scripts/);
  } finally {
    globalThis.fetch = origFetch;
  }

  await executeToolCall(
    {
      name: 'save_knowledge',
      args: { name: 'my-doc', title: 'Project Notes', tags: ['notes'], content: 'Use 60fps for reels.' },
    },
    ctx
  );
  const knowSearch = await executeToolCall({ name: 'search_knowledge', args: { query: '60fps' } }, ctx);
  assert.match(knowSearch.output, /Project Notes/);

  const imgPath = path.join(workDir, 'sample.png');
  await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240', '-frames:v', '1', imgPath]);
  const mediaImg = await executeToolCall({ name: 'inspect_media', args: { path: imgPath } }, ctx);
  assert.equal(mediaImg.ok, true);
  assert.equal(mediaImg.images.length, 1);
  assert.ok(mediaImg.images[0].length > 50);

  const vidPath = path.join(workDir, 'clip.mp4');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=320x240:d=1',
    '-pix_fmt',
    'yuv420p',
    vidPath,
  ]);
  const mediaVid = await executeToolCall({ name: 'inspect_media', args: { path: vidPath, timestamp_sec: 0.2 } }, ctx);
  assert.equal(mediaVid.ok, true);
  assert.equal(mediaVid.images.length, 1);
  assert.match(mediaVid.output, /320x240/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('inspect_media degrades gracefully when ffprobe output is unparseable', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-bad-probe-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const vidPath = path.join(tmpRoot, 'clip.mp4');
  await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1', '-pix_fmt', 'yuv420p', vidPath]);

  // Stub ffprobe to emit broken JSON (exit 0), as a corrupt/truncated probe can.
  const stubDir = path.join(tmpRoot, 'stub-bin');
  await fs.mkdir(stubDir);
  const badProbe = path.join(stubDir, 'ffprobe');
  await fs.writeFile(badProbe, '#!/bin/sh\necho "not json {{{"\n');
  await fs.chmod(badProbe, 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${stubDir}:${prevPath}`;
  try {
    const mediaVid = await executeToolCall({ name: 'inspect_media', args: { path: vidPath, timestamp_sec: 0.2 } }, ctx);
    assert.equal(mediaVid.ok, true);
    assert.equal(mediaVid.images.length, 1);
    assert.match(mediaVid.output, /codec=\?/);
  } finally {
    process.env.PATH = prevPath;
  }
});

test('move_file relocates files and folders with spaces, creating destination folders safely', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-move-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const srcDir = path.join(tmpRoot, 'Downloads');
  await fs.mkdir(srcDir, { recursive: true });
  const src = path.join(srcDir, 'WhatsApp Video 2026-11-19 at 1.39.46 AM.mp4');
  await fs.writeFile(src, 'clip-bytes');
  const dest = path.join(tmpRoot, 'Media & Photos', 'Videos & Movies', 'WhatsApp Video 2026-11-19 at 1.39.46 AM.mp4');

  const moved = await executeToolCall({ name: 'move_file', args: { source: src, destination: dest } }, ctx);
  assert.equal(moved.ok, true);
  assert.equal(await fs.readFile(dest, 'utf8'), 'clip-bytes');
  await assert.rejects(fs.stat(src));

  // Refuses to overwrite by default; explicit overwrite replaces the destination.
  const clashSrc = path.join(srcDir, 'clash.txt');
  await fs.writeFile(clashSrc, 'new');
  const clashDest = path.join(tmpRoot, 'Media & Photos', 'clash.txt');
  await fs.writeFile(clashDest, 'old');
  const refused = await executeToolCall({ name: 'move_file', args: { source: clashSrc, destination: clashDest } }, ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.output, /exists/i);
  assert.equal(await fs.readFile(clashDest, 'utf8'), 'old');
  const replaced = await executeToolCall({ name: 'move_file', args: { source: clashSrc, destination: clashDest, overwrite: true } }, ctx);
  assert.equal(replaced.ok, true);
  assert.equal(await fs.readFile(clashDest, 'utf8'), 'new');

  const folderSrc = path.join(srcDir, 'folder-to-move');
  const folderDest = path.join(tmpRoot, 'existing-folder');
  await fs.mkdir(folderSrc);
  await fs.writeFile(path.join(folderSrc, 'source.txt'), 'keep source');
  await fs.mkdir(folderDest);
  await fs.writeFile(path.join(folderDest, 'destination.txt'), 'keep destination');
  const refusedFolderReplace = await executeToolCall(
    { name: 'move_file', args: { source: folderSrc, destination: folderDest, overwrite: true } },
    ctx
  );
  assert.equal(refusedFolderReplace.ok, false);
  assert.match(refusedFolderReplace.output, /directory|folder/i);
  assert.equal(await fs.readFile(path.join(folderSrc, 'source.txt'), 'utf8'), 'keep source');
  assert.equal(await fs.readFile(path.join(folderDest, 'destination.txt'), 'utf8'), 'keep destination');

  // Directories move recursively.
  const dirSrc = path.join(tmpRoot, 'Album');
  await fs.mkdir(dirSrc);
  await fs.writeFile(path.join(dirSrc, 'a photo.png'), 'png');
  const movedDir = await executeToolCall({ name: 'move_file', args: { source: dirSrc, destination: path.join(tmpRoot, 'Media & Photos', 'Album') } }, ctx);
  assert.equal(movedDir.ok, true);
  assert.equal(await fs.readFile(path.join(tmpRoot, 'Media & Photos', 'Album', 'a photo.png'), 'utf8'), 'png');

  // A missing source fails cleanly instead of throwing.
  const missing = await executeToolCall(
    { name: 'move_file', args: { source: path.join(tmpRoot, 'nope.txt'), destination: path.join(tmpRoot, 'Media & Photos', 'nope.txt') } },
    ctx
  );
  assert.equal(missing.ok, false);
});

test('move_file batch moves many files in one call and reports each result', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-batchmove-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const src = path.join(tmpRoot, 'src');
  const dest = path.join(tmpRoot, 'dest');
  await fs.mkdir(src);
  await fs.mkdir(dest);
  await fs.writeFile(path.join(src, 'a.txt'), 'a');
  await fs.writeFile(path.join(src, 'b.txt'), 'b');

  const r = await executeToolCall(
    {
      name: 'move_file',
      args: {
        moves: [
          { source: path.join(src, 'a.txt'), destination: path.join(dest, 'a.txt') },
          { source: path.join(src, 'b.txt'), destination: path.join(dest, 'b.txt') },
          { source: path.join(src, 'missing.txt'), destination: path.join(dest, 'missing.txt') },
        ],
      },
    },
    ctx
  );

  assert.equal(r.ok, true);
  assert.equal(r.moved.length, 2, 'two files moved');
  assert.equal(r.failures.length, 1, 'one move failed (missing source)');
  assert.match(r.output, /Moved 2 of 3/);
  assert.equal(await fs.readFile(path.join(dest, 'a.txt'), 'utf8'), 'a');
  assert.equal(await fs.readFile(path.join(dest, 'b.txt'), 'utf8'), 'b');
});

test('move_file keeps an overwrite destination when the move cannot happen', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-failed-overwrite-'));
  const lockedSrcDir = path.join(tmpRoot, 'locked-src');
  t.after(async () => {
    await fs.chmod(lockedSrcDir, 0o755).catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const destDir = path.join(tmpRoot, 'dest');
  await fs.mkdir(lockedSrcDir);
  await fs.mkdir(destDir);
  const src = path.join(lockedSrcDir, 'keep.txt');
  const dest = path.join(destDir, 'keep.txt');
  await fs.writeFile(src, 'source survives');
  await fs.writeFile(dest, 'destination survives');

  // Renaming out of the folder needs write permission on it, so this move fails after the
  // destination has already been accepted for replacement.
  await fs.chmod(lockedSrcDir, 0o555);
  const res = await executeToolCall(
    { name: 'move_file', args: { source: src, destination: dest, overwrite: true } },
    ctx
  );
  await fs.chmod(lockedSrcDir, 0o755);

  assert.equal(res.ok, false);
  assert.equal(await fs.readFile(dest, 'utf8'), 'destination survives', 'a failed move must not delete the old destination');
  assert.equal(await fs.readFile(src, 'utf8'), 'source survives');
});

test('move_file single move keeps its from/to shape for callers', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-moveshape-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const src = path.join(tmpRoot, 'one.txt');
  await fs.writeFile(src, 'x');
  const r = await executeToolCall({ name: 'move_file', args: { source: src, destination: path.join(tmpRoot, 'two.txt') } }, ctx);
  assert.equal(r.ok, true);
  assert.ok(r.from && r.to, 'single move returns from/to');
  assert.equal(r.moved, undefined, 'single move does not return a moved array');
});

test('filesystem tools resolve relative paths against the session cwd, not process.cwd()', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-cwdrel-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };

  const wr = await executeToolCall({ name: 'write_file', args: { path: 'relative.txt', content: 'here' } }, ctx);
  assert.equal(wr.ok, true);
  assert.equal(await fs.readFile(path.join(tmpRoot, 'relative.txt'), 'utf8'), 'here', 'relative write lands in the session cwd');

  const rd = await executeToolCall({ name: 'read_file', args: { path: 'relative.txt' } }, ctx);
  assert.equal(rd.ok, true, 'relative read resolves to the session cwd');

  const mv = await executeToolCall({ name: 'move_file', args: { source: 'relative.txt', destination: 'moved.txt' } }, ctx);
  assert.equal(mv.ok, true, 'relative move resolves to the session cwd');
  assert.equal(await fs.readFile(path.join(tmpRoot, 'moved.txt'), 'utf8'), 'here');
});

test('sqlite_query resolves a relative db_path against the session cwd', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-sqliterel-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  const ctx = { paths, cwd: tmpRoot };
  const r = await executeToolCall(
    { name: 'sqlite_query', args: { db_path: 'rel.db', query: 'CREATE TABLE t(a); INSERT INTO t VALUES(1); SELECT * FROM t;' } },
    ctx
  );
  assert.equal(r.ok, true);
  await fs.access(path.join(tmpRoot, 'rel.db'), fs.constants.F_OK);
});

test('edit_file requires a unique target and replaces all only with replace_all', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-edit-uniq-'));
  const file = path.join(dir, 'a.txt');
  const ctx = { cwd: dir, paths: getRuntimePaths(dir) };

  // An ambiguous target is refused and the file is left untouched (no silent over-edit).
  await fs.writeFile(file, 'line one\nline two\nline one\n');
  const ambiguous = await executeToolCall(
    { name: 'edit_file', args: { path: file, target: 'line one', replacement: 'LINE' } },
    ctx
  );
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /appears 2 times/);
  assert.equal(await fs.readFile(file, 'utf8'), 'line one\nline two\nline one\n');

  // Explicit replace_all (boolean) replaces every occurrence.
  const all = await executeToolCall(
    { name: 'edit_file', args: { path: file, target: 'line one', replacement: 'LINE', replace_all: true } },
    ctx
  );
  assert.equal(all.ok, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'LINE\nline two\nLINE\n');

  // A unique target edits in place, and a string "false" must NOT act as replace-all.
  await fs.writeFile(file, 'alpha\nbeta\ngamma\nbeta2\n');
  const unique = await executeToolCall(
    { name: 'edit_file', args: { path: file, target: 'beta\ngamma', replacement: 'B\nG', replace_all: 'false' } },
    ctx
  );
  assert.equal(unique.ok, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'alpha\nB\nG\nbeta2\n');

  // A string "false" must not enable replace-all on an ambiguous target either.
  await fs.writeFile(file, 'x\ny\nx\n');
  const strFalse = await executeToolCall(
    { name: 'edit_file', args: { path: file, target: 'x', replacement: 'X', replace_all: 'false' } },
    ctx
  );
  assert.equal(strFalse.ok, false, 'string "false" must not enable replace-all');
  assert.equal(await fs.readFile(file, 'utf8'), 'x\ny\nx\n');

  await fs.rm(dir, { recursive: true, force: true });
});

test('read_document extracts plain text and documents and fails cleanly on missing or folder paths', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-doc-'));
  const ctx = { cwd: tmpRoot, paths: getRuntimePaths(tmpRoot) };
  try {
    await fs.writeFile(path.join(tmpRoot, 'note.md'), 'Line one\nLine two\n' + 'x'.repeat(3000));

    // Plain-text extraction with truncation.
    const plain = await executeToolCall({ name: 'read_document', args: { path: 'note.md', max_chars: 100 } }, ctx);
    assert.equal(plain.ok, true);
    assert.match(plain.output, /Line one/);
    assert.match(plain.output, /truncated/);
    // A huge plain-text file is read with a bounded prefix instead of being slurped
    // into memory whole; the note is honest that the total is only a lower bound.
    await fs.writeFile(path.join(tmpRoot, 'big.log'), 'Big doc start\n' + 'y'.repeat(9 * 1024 * 1024));
    const bigLog = await executeToolCall({ name: 'read_document', args: { path: 'big.log', max_chars: 200 } }, ctx);
    assert.equal(bigLog.ok, true);
    assert.match(bigLog.output, /Big doc start/);
    assert.match(bigLog.output, /truncated; document has more than \d+ characters/);
    const extracted = Number((bigLog.output.match(/extracted (\d+) characters/) || [])[1]);
    assert.ok(extracted > 0 && extracted < 100_000, `extracted ${extracted} characters should stay bounded`);

    // Missing file.
    const missing = await executeToolCall({ name: 'read_document', args: { path: 'ghost.docx' } }, ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.output, /File not found/);

    // A folder is not a document.
    const dir = await executeToolCall({ name: 'read_document', args: { path: '.' } }, ctx);
    assert.equal(dir.ok, false);
    assert.match(dir.output, /folder, not a document/);

    // Binary files are not documents: textutil exits 0 on a PNG and hands back NUL
    // mojibake, which used to be returned as "text" with ok: true.
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    await fs.writeFile(path.join(tmpRoot, 'image.dat'), pngBytes);
    const binary = await executeToolCall({ name: 'read_document', args: { path: 'image.dat' } }, ctx);
    assert.equal(binary.ok, false);
    assert.match(binary.output, /binary data/);

    // The plain-text fast path is guarded too, not just textutil.
    await fs.writeFile(path.join(tmpRoot, 'blob.txt'), pngBytes);
    const binaryText = await executeToolCall({ name: 'read_document', args: { path: 'blob.txt' } }, ctx);
    assert.equal(binaryText.ok, false);
    assert.match(binaryText.output, /binary data/);

    // No path argument at all: an honest "needs a file path", not the old fall-through
    // that resolved to the cwd and misreported it as "a folder, not a document".
    const argless = await executeToolCall({ name: 'read_document', args: {} }, ctx);
    assert.equal(argless.ok, false);
    assert.match(argless.output, /needs a file path/);

    // read_file-style aliases reach read_document too: {file, limit} is what models emit.
    const aliased = await executeToolCall({ name: 'read_document', args: { file: 'note.md', limit: 120 } }, ctx);
    assert.equal(aliased.ok, true);
    assert.match(aliased.output, /Line one/);
    assert.match(aliased.output, /truncated/);

    // Round-trip a real RTF through macOS textutil when available.
    if (process.platform === 'darwin') {
      await execFileAsync('textutil', ['-convert', 'rtf', '-output', path.join(tmpRoot, 'doc.rtf'), path.join(tmpRoot, 'note.md')]);
      const rtf = await executeToolCall({ name: 'read_document', args: { path: 'doc.rtf' } }, ctx);
      assert.equal(rtf.ok, true);
      assert.match(rtf.output, /Line one/);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('search_files searches a file root instead of reporting no matches', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-search-'));
  const file = path.join(tmpRoot, 'package.json');
  await fs.writeFile(file, '{\n  "name": "localgravity",\n  "version": "1.0.0"\n}\n');
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const byContent = await executeToolCall({ name: 'search_files', args: { root: file, query: 'version' } }, ctx);
  assert.equal(byContent.ok, true);
  assert.match(byContent.output, /package\.json:3:/);
  assert.doesNotMatch(byContent.output, /No matches/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('search_files explains a missing root instead of reporting no matches', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-search-missing-'));
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const missing = await executeToolCall(
    { name: 'search_files', args: { root: path.join(tmpRoot, 'gone'), query: 'needle' } },
    ctx,
  );
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Path does not exist/);
  assert.doesNotMatch(missing.output, /No matches/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('search_files says when results hit the match cap', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-search-cap-'));
  const body = Array.from({ length: 80 }, (_, i) => `needle ${i + 1}`).join('\n');
  await fs.writeFile(path.join(tmpRoot, 'many.txt'), `${body}\n`);
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const capped = await executeToolCall({ name: 'search_files', args: { root: tmpRoot, query: 'needle' } }, ctx);
  assert.equal(capped.ok, true);
  assert.match(capped.output, /60-match cap/);
  assert.match(capped.output, /many\.txt:60:/);
  assert.doesNotMatch(capped.output, /many\.txt:61:/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});
test('read_file explains bad ranges instead of returning an empty success', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-readrange-'));
  const file = path.join(tmpRoot, 'a.txt');
  await fs.writeFile(file, 'one\ntwo\nthree\n');
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const pastEnd = await executeToolCall({ name: 'read_file', args: { path: file, start_line: 99 } }, ctx);
  assert.equal(pastEnd.ok, false);
  assert.match(pastEnd.output, /past the end/);

  const reversed = await executeToolCall({ name: 'read_file', args: { path: file, start_line: 3, end_line: 1 } }, ctx);
  assert.equal(reversed.ok, false);
  assert.match(reversed.output, /before start_line/);

  const dirArg = await executeToolCall({ name: 'read_file', args: { path: tmpRoot } }, ctx);
  assert.equal(dirArg.ok, false);
  assert.match(dirArg.output, /is a directory/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('list_dir distinguishes a missing path from a file and clamps max_entries', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-listdir-'));
  const file = path.join(tmpRoot, 'a.txt');
  await fs.writeFile(file, 'x');
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const missing = await executeToolCall({ name: 'list_dir', args: { path: path.join(tmpRoot, 'nope') } }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Path does not exist/);

  const fileArg = await executeToolCall({ name: 'list_dir', args: { path: file } }, ctx);
  assert.equal(fileArg.ok, false);
  assert.match(fileArg.output, /is a file, not a directory/);

  const zero = await executeToolCall({ name: 'list_dir', args: { path: tmpRoot, max_entries: 0 } }, ctx);
  assert.equal(zero.ok, true);
  assert.match(zero.output, /a\.txt/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('edit_file reports no-op and missing targets instead of claiming success', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-edit-'));
  const file = path.join(tmpRoot, 'a.txt');
  await fs.writeFile(file, 'alpha\nbeta\n');
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };

  const noop = await executeToolCall({ name: 'edit_file', args: { path: file, target: 'beta', replacement: 'beta' } }, ctx);
  assert.equal(noop.ok, false);
  assert.match(noop.output, /identical to the target/);

  const missing = await executeToolCall(
    { name: 'edit_file', args: { path: path.join(tmpRoot, 'zzz.txt'), target: 'x', replacement: 'y' } },
    ctx
  );
  assert.equal(missing.ok, false);
  assert.match(missing.output, /File not found/);
  assert.equal(await fs.readFile(file, 'utf8'), 'alpha\nbeta\n');

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('move_file renames case-only targets instead of deleting the source', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-case-'));
  const ctx = { paths: getRuntimePaths(path.join(tmpRoot, 'home')), cwd: tmpRoot };
  await fs.writeFile(path.join(tmpRoot, 'Alpha.txt'), 'keep-me');

  const renamed = await executeToolCall(
    { name: 'move_file', args: { source: path.join(tmpRoot, 'Alpha.txt'), destination: path.join(tmpRoot, 'alpha.txt') } },
    ctx
  );
  assert.equal(renamed.ok, true);
  const kept = (await fs.readdir(tmpRoot)).find((name) => name.toLowerCase() === 'alpha.txt');
  assert.ok(kept, 'renamed file exists');
  assert.equal(await fs.readFile(path.join(tmpRoot, kept), 'utf8'), 'keep-me');

  await fs.writeFile(path.join(tmpRoot, 'b.txt'), 'other');
  const blocked = await executeToolCall(
    { name: 'move_file', args: { source: path.join(tmpRoot, 'b.txt'), destination: path.join(tmpRoot, kept) } },
    ctx
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /Destination already exists/);

  await fs.rm(tmpRoot, { recursive: true, force: true });
});
