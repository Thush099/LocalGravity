import { isUtf8 } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expandUserPath, isFolder } from './safety.mjs';

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Read a yes/no argument: a model may send "false" as text, which is truthy in JS. */
function isTrue(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === true || /^(?:true|1|yes)$/i.test(String(value));
}

export function buildCompactDiff(oldText, newText, filePath) {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const lines = [`--- ${filePath}`, `+++ ${filePath}`];
  const max = Math.max(oldLines.length, newLines.length);
  let shown = 0;

  for (let i = 0; i < max && shown < 80; i++) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a !== b) {
      if (a !== undefined) {
        lines.push(`-${a}`);
        shown++;
      }
      if (b !== undefined) {
        lines.push(`+${b}`);
        shown++;
      }
    }
  }
  if (shown >= 80) lines.push('... (diff truncated)');
  return lines.join('\n');
}

export async function listDir({ path: dirPath, recursive = false, max_entries = 120 }, opts = {}) {
  const resolved = expandUserPath(dirPath || '.', opts.cwd);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat) {
    return {
      ok: false,
      output: `Path does not exist: ${resolved}. Use list_dir on its parent or search_files to find it.`,
    };
  }
  if (!stat.isDirectory()) {
    return { ok: false, output: `${resolved} is a file, not a directory. Use read_file to read it.` };
  }
  const limit = Math.max(1, Number(max_entries) || 120);
  const results = [];
  const MAX_DEPTH = 12;

  async function walk(curDir, relPrefix = '', depth = 0) {
    if (results.length >= limit) return;
    if (depth > MAX_DEPTH) return;
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(curDir, entry.name);
      const display = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        results.push(`[DIR]  ${display}/`);
        if (recursive) await walk(full, display, depth + 1);
      } else {
        try {
          const st = await fs.stat(full);
          results.push(`[FILE] ${display} (${formatBytes(st.size)})`);
        } catch {
          results.push(`[FILE] ${display}`);
        }
      }
    }
  }

  await walk(resolved);
  const header = `Directory: ${resolved} (${results.length} shown)`;
  return {
    ok: true,
    output: results.length > 0 ? `${header}\n${results.join('\n')}` : `${header}\n(empty)`,
  };
}

export async function readFileTool({ path: filePath, start_line = 1, end_line }, opts = {}) {
  const resolved = expandUserPath(filePath, opts.cwd);
  let raw;
  try {
    raw = await fs.readFile(resolved, 'utf8');
  } catch (error) {
    if (error?.code === 'EISDIR') {
      return { ok: false, output: `${resolved} is a directory. Use list_dir to see what it contains.` };
    }
    throw error;
  }
  const lines = raw.split(/\r?\n/);
  const total = lines.length;
  const start = Math.max(1, Number(start_line) || 1);
  const requestedEnd = end_line === undefined || end_line === null || end_line === '' ? null : Number(end_line);
  if (requestedEnd !== null && !Number.isFinite(requestedEnd)) {
    return { ok: false, output: `end_line must be a number (got "${end_line}").` };
  }
  if (requestedEnd !== null && requestedEnd < start) {
    return { ok: false, output: `end_line (${requestedEnd}) is before start_line (${start}); read a forward range.` };
  }
  if (start > total) {
    return { ok: false, output: `start_line ${start} is past the end of ${resolved} (${total} lines).` };
  }
  const maxLines = 250;
  const end = Math.min(total, requestedEnd ?? start + maxLines - 1);
  const slice = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`);
  const truncatedNote = end < lines.length ? `\n... (${lines.length - end} more lines)` : '';
  return {
    ok: true,
    output: `File: ${resolved} (lines ${start}-${end} of ${lines.length})\n${slice.join('\n')}${truncatedNote}`,
  };
}

/** The text a content argument stands for; a model may send JSON as an object. */
export function fileText(content) {
  return content && typeof content === 'object' ? `${JSON.stringify(content, null, 2)}\n` : String(content ?? '');
}

export async function writeFileTool({ path: filePath, content, overwrite }, opts = {}) {
  const resolved = expandUserPath(filePath, opts.cwd);
  if (content === undefined || content === null) {
    return {
      ok: false,
      output: `write_file needs "content"; nothing was written to ${resolved}. Send the full text, or content: "" for an empty file.`,
    };
  }
  let oldContent = '';
  let existed = false;
  try {
    oldContent = await fs.readFile(resolved, 'utf8');
    existed = true;
  } catch {
    existed = false;
  }
  if (existed && !isTrue(overwrite, true)) {
    return { ok: false, output: `File already exists and overwrite=false: ${resolved}` };
  }
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const nextContent = fileText(content);
  await fs.writeFile(resolved, nextContent, 'utf8');
  const diff = buildCompactDiff(oldContent, nextContent, resolved);
  return {
    ok: true,
    output: `${existed ? 'Updated' : 'Created'} ${resolved} (${Buffer.byteLength(nextContent, 'utf8')} bytes)`,
    diff,
  };
}

/**
 * Move or rename a file or folder without shell quoting. Creates missing destination folders,
 * refuses to clobber existing paths unless overwrite=true, and falls back to copy+delete across volumes.
 */
/**
 * Ancestors of `dir` that do not exist yet (deepest first), so a move can report which folders
 * it created and undo can remove them again only if they end up empty.
 */
async function collectMissingDirs(dir) {
  const missing = [];
  let cur = dir;
  while (cur && cur !== path.dirname(cur)) {
    const exists = await fs.stat(cur).then(() => true).catch(() => false);
    if (exists) break;
    missing.push(cur);
    cur = path.dirname(cur);
  }
  return missing;
}

/**
 * Where each move would really land. A file keeps its name inside an existing folder, or a
 * path that ends in a slash. A folder moves inside an existing one unless both share a name,
 * which is a clash. Everything is worked out before the first move, so what the user
 * approved is what happens.
 */
export function planMoves({ source, destination, moves, overwrite = false }, cwd) {
  const items =
    Array.isArray(moves) && moves.length > 0
      ? moves.map((item) => normalizeMoveItem(item || {}, overwrite))
      : [normalizeMoveItem({ source, destination, overwrite })];
  return items.map((item) => {
    if (!item.source || !item.destination) return { source: '', destination: '', overwrite: false };
    const from = expandUserPath(String(item.source), cwd);
    const to = expandUserPath(String(item.destination), cwd);
    const replace = isTrue(item.overwrite);
    const name = path.basename(from);
    const sameName = path.basename(to).toLowerCase() === name.toLowerCase();
    const goesInside = isFolder(from)
      ? isFolder(to) && !sameName && !replace
      : isFolder(to) || (String(item.destination).endsWith('/') && !sameName);
    return { source: from, destination: goesInside ? path.join(to, name) : to, overwrite: replace };
  });
}

async function moveOneFile({ source: resolvedSource, destination: resolvedDest, overwrite }, keepReplaced) {
  if (!resolvedSource || !resolvedDest) {
    return { ok: false, output: 'move_file requires both "source" and "destination" paths.' };
  }
  if (resolvedSource === resolvedDest) {
    return { ok: false, output: 'Source and destination are the same path.' };
  }
  if (resolvedDest.startsWith(resolvedSource + path.sep)) {
    return { ok: false, output: `Cannot move "${resolvedSource}" into its own subfolder "${resolvedDest}".` };
  }

  let srcStat;
  try {
    srcStat = await fs.stat(resolvedSource);
  } catch {
    return { ok: false, output: `Source not found: ${resolvedSource}` };
  }

  const destStat = await fs.stat(resolvedDest).catch(() => null);
  // On a case-insensitive volume "A.txt" -> "a.txt" resolves to the same inode.
  // Treating that as an overwrite deleted the source before renaming it.
  const sameFile = Boolean(destStat && srcStat.dev === destStat.dev && srcStat.ino === destStat.ino);
  if (destStat && !sameFile && (srcStat.isDirectory() || destStat.isDirectory())) {
    return { ok: false, output: `Destination already exists: ${resolvedDest}. move_file cannot replace or merge folders; use another name.` };
  }
  if (destStat && !sameFile && !overwrite) {
    return { ok: false, output: `Destination already exists: ${resolvedDest}. Use another name, or overwrite: true to replace it.` };
  }
  // rename(2) replaces an existing destination file atomically. Do not delete it first:
  // that destroyed the old file even when the rename then failed (a read-only source
  // folder, for example), losing the destination without performing the move.
  const destDir = path.dirname(resolvedDest);
  const createdDirs = await collectMissingDirs(destDir);
  await fs.mkdir(destDir, { recursive: true });
  const replaced = destStat && !sameFile && keepReplaced ? await keepReplaced(resolvedDest) : undefined;
  try {
    await fs.rename(resolvedSource, resolvedDest);
  } catch (err) {
    if (err.code === 'EXDEV') {
      // Cross-volume move: copy then delete the original.
      await fs.cp(resolvedSource, resolvedDest, { recursive: true, force: true });
      await fs.rm(resolvedSource, { recursive: true, force: true });
    } else {
      if (replaced) await fs.rm(replaced, { force: true });
      return { ok: false, output: `move_file failed: ${err.message}` };
    }
  }

  const kind = srcStat.isDirectory() ? 'folder' : 'file';
  const lost = replaced === null ? ' (the file it replaced was too large to keep, so undo cannot bring that back)' : '';
  return {
    ok: true,
    output: `Moved ${kind} ${resolvedSource} -> ${resolvedDest}${lost}`,
    from: resolvedSource,
    to: resolvedDest,
    createdDirs,
    ...(replaced ? { replaced } : {}),
  };
}

function normalizeMoveItem(item = {}, fallbackOverwrite = false) {
  return {
    source: item.source ?? item.from ?? item.src ?? item.file ?? item.path,
    destination: item.destination ?? item.to ?? item.dest ?? item.target,
    overwrite: item.overwrite ?? fallbackOverwrite ?? false,
  };
}

/**
 * `keepReplaced` saves a file about to be overwritten and returns where, or null when it is
 * too large to keep.
 */
export async function moveFileTool(args, { cwd, keepReplaced } = {}) {
  const items = planMoves(args, cwd);
  const results = [];
  for (const item of items) results.push(await moveOneFile(item, keepReplaced));

  // A single move keeps the exact shape existing callers depend on.
  if (items.length === 1) return results[0];

  const done = results.filter((r) => r.ok);
  const moved = done.map(({ ok: _ok, output: _output, ...move }) => move);
  const failures = results.filter((r) => !r.ok).map((r) => r.output);
  const output = [
    `Moved ${moved.length} of ${items.length} items.`,
    ...done.map((r) => `  ${r.output}`),
    ...(failures.length ? ['', 'Failed:', ...failures.map((f) => `  - ${f}`)] : []),
  ].join('\n');
  return { ok: moved.length > 0, output, moved, failures };
}

const indentOf = (line) => /^[ \t]*/.exec(line)[0];

/**
 * Find a target whose lines match apart from the spaces around them, and replace it with
 * the file's own indentation. Returns the updated text, or how many places matched when it
 * was not exactly one, or `indentation: true` when the indents do not line up.
 */
function replaceLoosely(original, target, replacement) {
  const lines = original.split('\n');
  let wanted = target.split(/\r?\n/);
  let next = replacement.split(/\r?\n/);
  // A blank first or last line in the target is only how the model quoted it.
  if (!wanted[0].trim()) {
    wanted = wanted.slice(1);
    if (next.length > 1 && !next[0].trim()) next = next.slice(1);
  }
  if (wanted.length > 1 && !wanted.at(-1).trim()) {
    wanted = wanted.slice(0, -1);
    if (next.length > 1 && !next.at(-1).trim()) next = next.slice(0, -1);
  }
  if (!wanted.some((line) => line.trim())) return { places: 0 };

  const starts = [];
  for (let i = 0; i <= lines.length - wanted.length; i++) {
    if (wanted.every((line, j) => lines[i + j].trim() === line.trim())) starts.push(i);
  }
  if (starts.length !== 1) return { places: starts.length };
  const at = starts[0];

  // Each indent the model used must stand for one indent in the file.
  const indents = new Map();
  for (const [j, line] of wanted.entries()) {
    if (!line.trim()) continue;
    const actual = indentOf(lines[at + j]);
    if ((indents.get(indentOf(line)) ?? actual) !== actual) return { places: 1, indentation: true };
    indents.set(indentOf(line), actual);
  }
  const firstWanted = wanted.find((line) => line.trim());
  const firstNext = next.find((line) => line.trim()) ?? '';
  if (indentOf(firstNext) === indentOf(firstWanted)) {
    const known = [...indents.keys()].sort((x, y) => y.length - x.length);
    next = next.map((line) => {
      const indent = known.find((candidate) => line.startsWith(candidate));
      return line.trim() && indent !== undefined ? indents.get(indent) + line.slice(indent.length) : line;
    });
  }
  const ending = lines[at].endsWith('\r') ? '\r' : '';
  const lastEnding = lines[at + wanted.length - 1].endsWith('\r') ? '\r' : '';
  next = next.map((line, j) => line + (j === next.length - 1 ? lastEnding : ending));
  return { updated: [...lines.slice(0, at), ...next, ...lines.slice(at + wanted.length)].join('\n') };
}

/** The lines around the first line of a target, so the model can correct itself at once. */
function closestLines(original, needle, resolved) {
  const firstLine = needle
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length >= 3);
  if (!firstLine) return '';
  const lines = original.split(/\r?\n/);
  const hit = lines.findIndex((line) => line.toLowerCase().includes(firstLine.slice(0, 24).toLowerCase()));
  if (hit === -1) return '';
  const start = Math.max(0, hit - 2);
  const preview = lines
    .slice(start, Math.min(lines.length, hit + 6))
    .map((line, index) => `${start + index + 1}: ${line}`)
    .join('\n');
  return `\nClosest lines in ${resolved}:\n${preview}`;
}

/**
 * Work out what an edit_file call would do to a file's bytes, for both the edit and its
 * approval preview. Returns `{ original, updated }`, or `{ error }` with how to recover.
 */
export function planEdit(raw, { target, replacement, replace_all }, resolved) {
  if (!isUtf8(raw)) {
    return { error: `${resolved} is not UTF-8 text, so editing it would damage it. Convert it to UTF-8 first.` };
  }
  const original = raw.toString('utf8');
  let needle = String(target || '');
  let next = String(replacement ?? '');
  if (!needle) return { error: `Target snippet cannot be empty when editing ${resolved}` };
  // In a file with Windows line endings throughout, so are the target and replacement.
  if (/\r\n/.test(original) && !/(?:^|[^\r])\n/.test(original)) {
    needle = needle.replace(/\r?\n/g, '\r\n');
    next = next.replace(/\r?\n/g, '\r\n');
  }

  const occurrences = original.split(needle).length - 1;
  if (occurrences === 1) return { original, updated: original.replace(needle, () => next) };
  if (occurrences > 1) {
    // Never silently edit several places at once: the model meant one edit, so ask for
    // more context (or an explicit replace_all) instead of over-writing the file.
    if (isTrue(replace_all)) return { original, updated: original.replaceAll(needle, () => next) };
    return {
      error: `Target snippet appears ${occurrences} times in ${resolved}. Add more surrounding context to make it unique, or pass replace_all: true to replace all ${occurrences}.`,
    };
  }
  const loose = replaceLoosely(original, needle, next);
  if (loose.updated !== undefined) return { original, updated: loose.updated };
  if (loose.places > 1) {
    return {
      error: `Target snippet is not in ${resolved} exactly, and matches ${loose.places} places when spaces are ignored. Copy it exactly, with its indentation and more surrounding lines.`,
    };
  }
  const problem = loose.indentation
    ? `Target snippet has different indentation from ${resolved}. Copy the lines exactly, spaces included.`
    : `Target snippet not found in ${resolved}.`;
  return { error: `${problem}${closestLines(original, needle, resolved)}` };
}

export async function editFileTool({ path: filePath, target, replacement, replace_all }, opts = {}) {
  const resolved = expandUserPath(filePath, opts.cwd);
  if (String(target ?? '') === String(replacement ?? '')) {
    return { ok: false, output: `Replacement is identical to the target; ${resolved} would not change.` };
  }
  let raw;
  try {
    raw = await fs.readFile(resolved);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, output: `File not found: ${resolved}. Use write_file to create it.` };
    }
    throw error;
  }
  const { error, original, updated } = planEdit(raw, { target, replacement, replace_all }, resolved);
  if (error) return { ok: false, output: error };

  await fs.writeFile(resolved, updated, 'utf8');
  return {
    ok: true,
    output: `Edited ${resolved}`,
    diff: buildCompactDiff(original, updated, resolved),
  };
}

export async function searchFilesTool({ root, query, glob }, opts = {}) {
  const resolvedRoot = expandUserPath(root || '.', opts.cwd);
  const needle = String(query || '').toLowerCase();
  if (!needle) return { ok: false, output: 'Query cannot be empty.' };

  const matches = [];
  const extFilter = glob && glob.startsWith('*.') ? glob.slice(1).toLowerCase() : null;
  const MAX_DEPTH = 12;
  const MAX_MATCHES = 60;
  // A wide search leaves keys out; a search the user approved inside a private folder works.
  const rootIsPrivate = opts.privateKind?.(resolvedRoot) === 'private';
  const isHidden = (file) => {
    const kind = opts.privateKind?.(file);
    return kind === 'settings' || (kind === 'private' && !rootIsPrivate);
  };

  async function scanFile(full, name) {
    if (extFilter && !name.toLowerCase().endsWith(extFilter)) return;
    if (name.toLowerCase().includes(needle)) {
      matches.push(`${full} (filename match)`);
    }
    try {
      const st = await fs.stat(full);
      if (st.size > 512 * 1024) return;
      const text = await fs.readFile(full, 'utf8');
      if (text.includes('\0')) return;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push(`${full}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
        }
      }
    } catch {
      // Skip binary/unreadable
    }
  }

  async function walk(dir, depth = 0) {
    if (matches.length >= MAX_MATCHES) return;
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= MAX_MATCHES) break;
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (isHidden(full)) continue;
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        await scanFile(full, entry.name);
      }
    }
  }

  // Walking a missing path readdir-failed silently and reported "No matches", which reads
  // as a completed search over an existing folder. Report the path error instead.
  const rootStat = await fs.stat(resolvedRoot).catch(() => null);
  if (!rootStat) {
    return {
      ok: false,
      output: `Path does not exist: ${resolvedRoot}. Check the root argument, or use list_dir on its parent to find the right path.`,
    };
  }
  if (rootStat.isFile()) {
    await scanFile(resolvedRoot, path.basename(resolvedRoot));
  } else if (rootStat.isDirectory()) {
    await walk(resolvedRoot);
  } else {
    return {
      ok: false,
      output: `${resolvedRoot} is not a regular file or directory, so there is nothing to search.`,
    };
  }
  if (matches.length === 0) {
    return { ok: true, output: `No matches for "${query}" under ${resolvedRoot}` };
  }
  // The cap truncates silently today, so a query with more hits looks like it has exactly 60.
  const capped = matches.length >= MAX_MATCHES
    ? `\n\n(Stopped at the ${MAX_MATCHES}-match cap; results may be incomplete. Narrow the root, query, or glob.)`
    : '';
  return { ok: true, output: `${matches.join('\n')}${capped}` };
}
