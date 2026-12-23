import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { moveFileTool } from '../tools/fs-tools.mjs';

/**
 * A bounded journal of recent file moves so organization is reversible. Every successful
 * move_file records its from -> to here; undo_file_moves walks the tail of the journal back,
 * restoring files to their original paths without ever clobbering what now lives there.
 */
const MAX_ENTRIES = 500;
const journalQueues = new Map();
// Files that a move replaced, kept so undo can bring them back. The oldest go first.
const MAX_KEPT_FILES = 50;
const MAX_KEPT_BYTES = 500 * 1024 * 1024;

/** Copy a file or link as it is, sharing the data when both are on the same disk. */
const copyAsIs = (from, to) =>
  fs.cp(from, to, {
    mode: constants.COPYFILE_FICLONE,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    force: false,
    errorOnExist: true,
  });

/** Copy a file about to be replaced; returns where, or null when it is too large to keep. */
export async function keepReplacedFile(paths, file) {
  if ((await fs.lstat(file)).size > MAX_KEPT_BYTES) return null;
  const folder = path.join(paths.root, 'replaced-files');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const kept = path.join(folder, `${Date.now()}-${crypto.randomUUID()}`);
  await copyAsIs(file, kept);

  let bytes = 0;
  const newestFirst = (await fs.readdir(folder)).sort().reverse();
  for (const [index, name] of newestFirst.entries()) {
    const stat = await fs.lstat(path.join(folder, name)).catch(() => null);
    bytes += stat?.size ?? 0;
    if (index >= MAX_KEPT_FILES || bytes > MAX_KEPT_BYTES) await fs.rm(path.join(folder, name), { force: true });
  }
  return kept;
}

async function readJournal(paths) {
  let raw;
  try {
    raw = await fs.readFile(paths.fileJournalFile);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw)) {
    await preserveUnreadableJournal(paths.fileJournalFile);
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    await preserveUnreadableJournal(paths.fileJournalFile);
    return [];
  }
  if (Array.isArray(parsed)) return parsed;
  await preserveUnreadableJournal(paths.fileJournalFile);
  return [];
}

async function preserveUnreadableJournal(file) {
  const backup = `${file}.corrupt-${Date.now()}-${crypto.randomUUID()}`;
  await fs.rename(file, backup);
  await fs.chmod(backup, 0o600);
}

async function writeJournal(paths, entries) {
  await fs.mkdir(path.dirname(paths.fileJournalFile), { recursive: true });
  await fs.writeFile(paths.fileJournalFile, JSON.stringify(entries.slice(-MAX_ENTRIES)));
}

function withJournalLock(paths, operation) {
  const file = paths?.fileJournalFile;
  if (!file) return operation();
  const previous = journalQueues.get(file) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  journalQueues.set(file, next);
  return next.finally(() => {
    if (journalQueues.get(file) === next) journalQueues.delete(file);
  });
}

/** Record completed moves so they can be undone. Best-effort: never fails the move itself. */
export async function recordFileMoves(paths, moves) {
  if (!paths?.fileJournalFile || !moves.length) return;
  try {
    await withJournalLock(paths, async () => {
      const entries = await readJournal(paths);
      entries.push(...moves.map(({ from, to, createdDirs, opId, replaced }) => ({
        ts: Date.now(),
        op: 'move',
        from,
        to,
        createdDirs: Array.isArray(createdDirs) ? createdDirs : [],
        opId: opId ?? null,
        ...(replaced ? { replaced } : {}),
      })));
      await writeJournal(paths, entries);
    });
  } catch {
    // A journal write failure must not turn a successful move into an error.
  }
}

export async function recentFileMoves(paths, count = 10) {
  return withJournalLock(paths, async () =>
    (await readJournal(paths)).slice(-Math.max(0, count))
  );
}

/**
 * Reverse recorded moves, most recent first. With no `count`, reverses the whole most
 * recent move operation — one file, or every file in the last batch. With a `count`,
 * reverses exactly that many recent moves. A move is skipped (never clobbered) when its
 * target has already been moved away or its original path is occupied again. Reversed
 * entries are dropped from the journal, as are moves whose target is gone for good, so a
 * later undo advances to earlier moves instead of wedging on a stale entry.
 */
export function undoFileMoves(paths, count = null) {
  return withJournalLock(paths, () => undoFileMovesUnlocked(paths, count));
}

async function undoFileMovesUnlocked(paths, count) {
  const entries = await readJournal(paths);
  // With no explicit count, reverse the whole most recent move operation: a single
  // move, or every file in the last batch (entries recorded together share an opId).
  let toUndo;
  if (count == null) {
    const last = entries[entries.length - 1];
    if (!last) {
      toUndo = [];
    } else if (last.opId == null) {
      toUndo = [last];
    } else {
      toUndo = [];
      for (let i = entries.length - 1; i >= 0 && entries[i].opId === last.opId; i -= 1) {
        toUndo.unshift(entries[i]);
      }
    }
  } else {
    const n = Math.min(Math.max(1, Math.floor(count) || 1), entries.length);
    toUndo = entries.slice(-n);
  }
  const undone = [];
  const skipped = [];
  const undoneRefs = new Set();
  const droppedRefs = new Set();

  for (const entry of [...toUndo].reverse()) {
    const target = await fs.stat(entry.to).catch(() => null);
    const origin = await fs.stat(entry.from).catch(() => null);
    // After a rename that only changed the case, both paths are the same file.
    const originFree = !origin || (target && origin.dev === target.dev && origin.ino === target.ino);
    if (!target) {
      skipped.push({ from: entry.from, to: entry.to, reason: 'already undone or moved away' });
      // This entry can never be reversed, so keep it out of the journal. Otherwise every
      // later undo reports the same stale skip and never reaches earlier moves.
      droppedRefs.add(entry);
      continue;
    }
    if (!originFree) {
      skipped.push({ from: entry.from, to: entry.to, reason: 'original path is occupied again' });
      continue;
    }
    const result = await moveFileTool({ source: entry.to, destination: entry.from, overwrite: false });
    if (result.ok) {
      let note = '';
      if (entry.replaced) {
        try {
          await copyAsIs(entry.replaced, entry.to);
          await fs.rm(entry.replaced, { force: true });
          note = 'and the file it had replaced';
        } catch (error) {
          note = error.code === 'ENOENT' ? 'the file it had replaced is no longer kept' : `the file it had replaced is still at ${entry.replaced}`;
        }
      }
      undone.push({ from: entry.from, to: entry.to, ...(note ? { note } : {}) });
      undoneRefs.add(entry);
      // Remove folders this move created (deepest first), but only when empty — rmdir refuses
      // non-empty dirs, so a folder the user already had, or that still holds files, stays.
      for (const dir of entry.createdDirs || []) {
        await fs.rmdir(dir).catch(() => {});
      }
    } else {
      skipped.push({ from: entry.from, to: entry.to, reason: result.output });
    }
  }

  if (undoneRefs.size > 0 || droppedRefs.size > 0) {
    await writeJournal(paths, entries.filter((e) => !undoneRefs.has(e) && !droppedRefs.has(e)));
  }

  return { undone, skipped };
}