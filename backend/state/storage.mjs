import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getRuntimePaths } from './paths.mjs';

export const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/;
const writeQueues = new Map();
const sessionSummariesCache = new Map();
const configCache = new Map();
const configSaveQueues = new Map();

export const DEFAULT_CONFIG = {
  provider: 'ollama',
  model: 'qwen3.5:4b',
  numCtx: 8192,
  thinking: false,
  thinkingMode: 'auto',
  answerStyle: 'adaptive',
  safetyMode: 'ask',
  customBaseUrl: '',
  customModel: '',
  apiKeys: {},
  allowedReadCommands: [],
  // Off by default: unsolicited notifications are noise, not a feature. The
  // toggle in Settings turns them on.
  agendaNotifications: false,
  agendaLeadMinutes: 5,
};

function sanitizeId(id, label = 'id') {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    const err = new Error(`Invalid ${label}: must match ${SAFE_ID_RE}`);
    // Ids arrive from request paths and bodies, so a bad one is a client error.
    // The HTTP layer maps statusCode 400; without it a malformed id was reported
    // as a 500 internal fault and logged as if the server had broken.
    err.statusCode = 400;
    throw err;
  }
  return id;
}

function buildSearchableMessages(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m || m.role === 'system' || typeof m.content !== 'string' || !m.content) continue;
    out.push({
      role: m.role,
      content: m.content,
    });
  }
  return out;
}

function toSessionCacheEntry(data) {
  return {
    summary: {
      id: data.id,
      title: data.title || 'Untitled Task',
      source: data.source || 'interactive',
      provider: data.provider || 'ollama',
      model: data.model || 'qwen3.5:4b',
      pinned: Boolean(data.pinned),
      cwd: data.cwd || '',
      mode: data.mode || 'auto',
      updatedAt: data.updatedAt || '',
      messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
    },
    titleLower: String(data.title || '').toLowerCase(),
    searchableMessages: buildSearchableMessages(data.messages),
  };
}

/**
 * Atomically write JSON via a serialized per-file queue and temp-file rename.
 */
export function atomicWriteJson(filePath, data, mode = 0o644) {
  return atomicWriteText(filePath, JSON.stringify(data, null, 2) + '\n', mode);
}

/** As atomicWriteJson, for text: a crash mid-write leaves the old file, never half of a new one. */
export function atomicWriteText(filePath, payload, mode = 0o644) {
  const prev = writeQueues.get(filePath) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`
    );
    try {
      await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode });
      await fs.chmod(tmpPath, mode);
      await fs.rename(tmpPath, filePath);
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  });
  writeQueues.set(filePath, next);
  return next;
}

/**
 * Run `fn` while holding a lock file beside `filePath`. Scheduled runs are separate processes,
 * so an in-memory queue cannot stop two of them reading, changing and saving the same file.
 */
export async function withFileLock(filePath, label, fn) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let handle = null;

  for (let i = 0; i < 40; i++) {
    try {
      handle = await fs.open(lockPath, 'wx');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > 15000) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 75));
    }
  }

  if (!handle) {
    throw new Error(`Timed out waiting for the ${label} lock.`);
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

/**
 * Read and parse JSON from disk, returning fallback when missing or corrupted.
 */
export async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function loadConfig(paths = getRuntimePaths()) {
  try {
    const st = await fs.stat(paths.configFile);
    const cached = configCache.get(paths.configFile);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return structuredClone(cached.data);
    }
    const saved = await readJsonSafe(paths.configFile, {});
    const merged = {
      ...DEFAULT_CONFIG,
      ...(saved && typeof saved === 'object' ? saved : {}),
      apiKeys: {
        ...DEFAULT_CONFIG.apiKeys,
        ...(saved?.apiKeys && typeof saved.apiKeys === 'object' ? saved.apiKeys : {}),
      },
    };
    configCache.set(paths.configFile, { mtimeMs: st.mtimeMs, data: merged });
    return structuredClone(merged);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

async function preserveMalformedConfig(file) {
  let raw;
  try {
    raw = await fs.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const text = raw.toString('utf8');
    if (Buffer.from(text, 'utf8').equals(raw)) {
      JSON.parse(text);
      return;
    }
  } catch {
    // Keep the original bytes before a settings save replaces an unreadable config.
  }

  const backupPath = `${file}.corrupt-${Date.now()}-${crypto.randomUUID()}`;
  const handle = await fs.open(backupPath, 'wx', 0o600);
  try {
    await handle.writeFile(raw);
    await handle.chmod(0o600);
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(backupPath).catch(() => {});
    throw error;
  }
  await handle.close();
}

export async function saveConfig(patch, paths = getRuntimePaths()) {
  const file = paths.configFile;
  const previous = configSaveQueues.get(file) || Promise.resolve();
  const save = previous.catch(() => {}).then(async () => {
    await preserveMalformedConfig(file);
    const current = await loadConfig(paths);
    const apiKeys = { ...current.apiKeys };
    if (patch?.apiKeys && typeof patch.apiKeys === 'object') {
      for (const [key, value] of Object.entries(patch.apiKeys)) {
        if (value === null) delete apiKeys[key];
        else apiKeys[key] = value;
      }
    }
    const updated = { ...current, ...patch, apiKeys };
    await atomicWriteJson(file, updated, 0o600);
    try {
      const st = await fs.stat(file);
      configCache.set(file, { mtimeMs: st.mtimeMs, data: updated });
    } catch {
      configCache.delete(file);
    }
    return structuredClone(updated);
  });
  configSaveQueues.set(file, save);
  try {
    return await save;
  } finally {
    if (configSaveQueues.get(file) === save) configSaveQueues.delete(file);
  }
}

export async function saveSession(session, paths = getRuntimePaths()) {
  const id = sanitizeId(session?.id, 'session id');
  await fs.mkdir(paths.sessionsDir, { recursive: true });
  const normalized = {
    ...session,
    id,
    updatedAt: session.updatedAt || new Date().toISOString(),
    messages: Array.isArray(session.messages) ? session.messages : [],
  };
  await atomicWriteJson(path.join(paths.sessionsDir, `${id}.json`), normalized, 0o600);
  sessionSummariesCache.get(paths.sessionsDir)?.delete(id);
  return normalized;
}

export async function loadSession(id, paths = getRuntimePaths()) {
  const safeId = sanitizeId(id, 'session id');
  return readJsonSafe(path.join(paths.sessionsDir, `${safeId}.json`), null);
}

async function ensureSessionCachePopulated(paths = getRuntimePaths()) {
  const entries = await fs.readdir(paths.sessionsDir, { withFileTypes: true });
  const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.json'));
  let dirCache = sessionSummariesCache.get(paths.sessionsDir);
  if (!dirCache) {
    dirCache = new Map();
    sessionSummariesCache.set(paths.sessionsDir, dirCache);
  }

  const activeIds = new Set();
  await Promise.all(
    jsonFiles.map(async (entry) => {
      const idFromFile = entry.name.slice(0, -5);
      const file = path.join(paths.sessionsDir, entry.name);
      activeIds.add(idFromFile);
      // Scheduled runs write from another process, so go by the file. Taking its time before
      // reading means that a write in between is picked up on the next call.
      const mtimeMs = await fs.stat(file).then((st) => st.mtimeMs, () => null);
      if (dirCache.get(idFromFile)?.mtimeMs === mtimeMs) return;
      const data = await readJsonSafe(file, null);
      if (data?.id === idFromFile) dirCache.set(idFromFile, { ...toSessionCacheEntry(data), mtimeMs });
    })
  );

  for (const cachedId of dirCache.keys()) {
    if (!activeIds.has(cachedId)) dirCache.delete(cachedId);
  }

  return dirCache;
}

/** Cap on the session-list response; pinned and most-recent sessions sort first. */
export const MAX_LISTED_SESSIONS = 300;

export async function listSessions(paths = getRuntimePaths()) {
  try {
    const dirCache = await ensureSessionCachePopulated(paths);
    const summaries = [...dirCache.values()].map((entry) => entry.summary);
    summaries.sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (b.updatedAt || '').localeCompare(a.updatedAt || '')
    );
    return summaries.slice(0, MAX_LISTED_SESSIONS);
  } catch {
    return [];
  }
}

export async function deleteSession(id, paths = getRuntimePaths()) {
  const safeId = sanitizeId(id, 'session id');
  try {
    await fs.unlink(path.join(paths.sessionsDir, `${safeId}.json`));
    sessionSummariesCache.get(paths.sessionsDir)?.delete(safeId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Full-text search across stored conversations using the in-memory index, returning a matching snippet per session.
 */
export async function searchSessions(query, paths = getRuntimePaths(), { limit = 30 } = {}) {
  const terms = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 2);
  if (terms.length === 0) return [];

  let dirCache;
  try {
    dirCache = await ensureSessionCachePopulated(paths);
  } catch {
    return [];
  }

  const results = [];

  for (const entry of dirCache.values()) {
    const titleScore = terms.reduce((n, term) => n + (entry.titleLower.includes(term) ? 1 : 0), 0);

    let bestMessage = null;
    let bestScore = 0;
    let bestIndex = 0;
    for (const message of entry.searchableMessages) {
      const lower = message.content.toLowerCase();
      let score = 0;
      let firstIndex = -1;
      for (const term of terms) {
        const found = lower.indexOf(term);
        if (found !== -1) {
          score += 1;
          if (firstIndex === -1) firstIndex = found;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestMessage = message;
        bestIndex = Math.max(0, firstIndex);
      }
    }

    if (!bestMessage && titleScore === 0) continue;

    const snippetSource = bestMessage
      ? String(bestMessage.content).slice(Math.max(0, bestIndex - 60), Math.max(0, bestIndex - 60) + 220)
      : '';
    results.push({
      ...entry.summary,
      score: titleScore * 2 + bestScore,
      matchRole: bestMessage?.role || 'title',
      snippet: snippetSource.replace(/\s+/g, ' ').trim(),
    });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  return results.slice(0, Math.max(1, limit)).map(({ score, ...rest }) => rest);
}

export async function loadAutomations(paths = getRuntimePaths()) {
  const data = await readJsonSafe(paths.automationsFile, []);
  return Array.isArray(data) ? data : [];
}

export async function saveAutomations(list, paths = getRuntimePaths()) {
  if (!Array.isArray(list)) {
    throw new Error('Automations must be an array');
  }
  await atomicWriteJson(paths.automationsFile, list, 0o600);
  return list;
}
