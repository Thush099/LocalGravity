import fs from 'node:fs/promises';
import path from 'node:path';
import { getRuntimePaths } from './state/paths.mjs';
import { formatFrontmatter, parseFrontmatter } from './skills-engine.mjs';
import { atomicWriteText, withFileLock } from './state/storage.mjs';
import { hasWord, keywords } from './text-match.mjs';

const KNOWLEDGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const knowledgeDirCache = new Map();

/**
 * Drop the memoized knowledge index so external edits are reflected on the next read.
 */
export function invalidateKnowledgeCache(knowledgeDir) {
  knowledgeDirCache.delete(knowledgeDir);
}

export function sanitizeKnowledgeName(name) {
  if (typeof name !== 'string' || !KNOWLEDGE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid knowledge doc name "${name}": use letters, digits, hyphens, and underscores.`
    );
  }
  return name;
}

const DEFAULT_MEMORY_BODY = `# Persistent Memory & User Preferences

Record stable preferences, machine conventions, preferred editing styles, and personal facts here so the agent remembers them across every session.

- OS: macOS (Apple Silicon M4, 16 GB RAM)
- Default file deletion policy: Move files to Trash instead of permanently deleting unless asked.
`;

const DEFAULT_LEARNED_FIXES_BODY = `# Autonomous Self-Learned Mistake Prevention Rules

Automatically programmed from past tool errors, command recoveries, and output struggles so LocalGravity improves on every run:

- Always verify target file paths and exact snippet lines before running edit_file, or use whitespace-tolerant matching.
- Always include /opt/homebrew/bin and /usr/local/bin in PATH when invoking ffmpeg, magick, or ollama on Apple Silicon.
`;

export async function ensureKnowledgeSeeded(paths = getRuntimePaths()) {
  await fs.mkdir(paths.knowledgeDir, { recursive: true });
  const memoryPath = path.join(paths.knowledgeDir, 'MEMORY.md');
  try {
    await fs.access(memoryPath);
  } catch {
    const seeded = formatFrontmatter(
      {
        title: 'User Memory & Preferences',
        tags: ['memory', 'preferences'],
      },
      DEFAULT_MEMORY_BODY
    );
    await fs.writeFile(memoryPath, seeded, 'utf8');
    knowledgeDirCache.delete(paths.knowledgeDir);
  }

  const fixesPath = path.join(paths.knowledgeDir, 'LEARNED_FIXES.md');
  try {
    await fs.access(fixesPath);
  } catch {
    const seededFixes = formatFrontmatter(
      {
        title: 'Self-Learned Mistake Prevention & Recovery Rules',
        tags: ['self-improvement', 'mistakes', 'auto-learned'],
      },
      DEFAULT_LEARNED_FIXES_BODY
    );
    await fs.writeFile(fixesPath, seededFixes, 'utf8');
    knowledgeDirCache.delete(paths.knowledgeDir);
  }
}

export async function listKnowledge(paths = getRuntimePaths()) {
  await fs.mkdir(paths.knowledgeDir, { recursive: true });
  try {
    const entries = await fs.readdir(paths.knowledgeDir, { withFileTypes: true });
    const mdEntries = entries.filter((e) => e.isFile() && e.name.endsWith('.md'));

    // Key the cache on each document's size and mtime, not the directory's: editing a
    // file in place leaves the directory mtime untouched, so a doc changed outside the
    // app (an editor saving MEMORY.md, a restored backup) would otherwise stay stale
    // here and in searchKnowledge until another file was created or removed.
    const files = await Promise.all(
      mdEntries.map(async (entry) => {
        const fullPath = path.join(paths.knowledgeDir, entry.name);
        try {
          return { entry, stat: await fs.stat(fullPath) };
        } catch {
          return null;
        }
      })
    );
    const present = files.filter(Boolean);
    const signature = present
      .map(({ entry, stat }) => `${entry.name}:${stat.size}:${stat.mtimeMs}`)
      .sort()
      .join('|');
    const cached = knowledgeDirCache.get(paths.knowledgeDir);
    if (cached && cached.signature === signature) {
      return cached.docs;
    }

    const loaded = await Promise.all(
      present.map(async ({ entry, stat }) => {
        const name = entry.name.slice(0, -3);
        const fullPath = path.join(paths.knowledgeDir, entry.name);
        try {
          const raw = await fs.readFile(fullPath, 'utf8');
          const parsed = parseFrontmatter(raw);
          return {
            summary: {
              name,
              title: parsed.title || name,
              tags: parsed.tags,
              sizeBytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
            },
            full: {
              name,
              title: parsed.title || name,
              tags: parsed.tags,
              content: parsed.body,
            },
          };
        } catch {
          return null;
        }
      })
    );

    const items = loaded.filter(Boolean);
    const rank = (name) => (name === 'LEARNED_FIXES' ? 0 : name === 'MEMORY' ? 1 : 2);
    items.sort((a, b) => {
      const ra = rank(a.summary.name);
      const rb = rank(b.summary.name);
      if (ra !== rb) return ra - rb;
      return a.summary.name.localeCompare(b.summary.name);
    });
    const docs = items.map((item) => item.summary);
    const fullDocs = items.map((item) => item.full);
    knowledgeDirCache.set(paths.knowledgeDir, { signature, docs, fullDocs });
    return docs;
  } catch {
    return [];
  }
}

export async function readKnowledge(name, paths = getRuntimePaths()) {
  const safeName = sanitizeKnowledgeName(name);
  const fullPath = path.join(paths.knowledgeDir, `${safeName}.md`);
  try {
    const raw = await fs.readFile(fullPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    return {
      name: safeName,
      title: parsed.title || safeName,
      tags: parsed.tags,
      content: parsed.body,
      raw,
      path: fullPath,
    };
  } catch {
    return null;
  }
}

export async function saveKnowledge(input, paths = getRuntimePaths()) {
  const safeName = sanitizeKnowledgeName(input?.name);
  await fs.mkdir(paths.knowledgeDir, { recursive: true });
  const fullPath = path.join(paths.knowledgeDir, `${safeName}.md`);
  const md = formatFrontmatter(
    {
      title: input.title || safeName,
      tags: Array.isArray(input.tags) ? input.tags : [],
    },
    input.content || ''
  );
  await atomicWriteText(fullPath, md);
  knowledgeDirCache.delete(paths.knowledgeDir);
  return { name: safeName, path: fullPath };
}

/** Models file preferences under names like "User Preferences"; only MEMORY reaches the prompt. */
export function isMemoryName(name) {
  const plain = String(name || '').toLowerCase().replace(/\.md$/, '').replace(/[^a-z]+/g, ' ').trim();
  return /^(?:(?:my|user|personal|saved|persistent|long term) )*(?:memory|memories|preferences?)(?: (?:and )?(?:memory|preferences?))?$/.test(plain);
}

const asBullet = (line) => String(line).trim().replace(/^(?:[-*•]|\d+\.)\s+/, '');
const comparable = (line) => asBullet(line).toLowerCase().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');

/**
 * Add lines to MEMORY, and drop outdated ones. It never replaces the file: a model asked to
 * remember one thing sends only that thing, and everything remembered before must survive.
 */
export async function updateMemory({ content = '', remove = '' }, paths = getRuntimePaths()) {
  await ensureKnowledgeSeeded(paths);
  return withFileLock(path.join(paths.knowledgeDir, 'MEMORY.md'), 'memory', async () => {
    const doc = await readKnowledge('MEMORY', paths);
    const lines = String(doc?.content || '').split('\n');
    const wanted = keywords(remove);
    const outdated = wanted.length
      ? lines.filter((line) => {
          if (!/^\s*[-*•]\s/.test(line)) return false;
          const words = keywords(line);
          return wanted.every((word) => hasWord(words, word));
        })
      : [];
    if (outdated.length > 3) return { added: [], removed: [], tooMany: outdated.length };

    const kept = lines.filter((line) => !outdated.includes(line));
    const known = new Set(kept.map(comparable));
    const added = [];
    for (const line of String(content || '').split('\n')) {
      const key = comparable(line);
      if (!key || /^\s*#/.test(line) || known.has(key)) continue;
      known.add(key);
      added.push(asBullet(line));
    }
    if (added.length || outdated.length) {
      await saveKnowledge(
        {
          name: 'MEMORY',
          title: doc?.title || 'User Memory & Preferences',
          tags: doc?.tags?.length ? doc.tags : ['memory', 'preferences'],
          content: [kept.join('\n').trimEnd(), ...added.map((line) => `- ${line}`)].filter(Boolean).join('\n'),
        },
        paths
      );
    }
    return { added, removed: outdated.map(asBullet) };
  });
}

/** What was saved in MEMORY, without its headings and starter sentence. */
function memoryLines(content) {
  return String(content || '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !/^\s*#/.test(line) && !line.startsWith('Record stable preferences, machine conventions'));
}

/** The part of MEMORY worth sending to a model: what was saved, newest kept when space is short. */
export function memoryExcerpt(content, maxChars) {
  const kept = [];
  let used = 0;
  for (const line of memoryLines(content).reverse()) {
    const text = kept.length ? line : line.slice(0, maxChars);
    if (used + text.length + 1 > maxChars + 1) break;
    kept.unshift(text);
    used += text.length + 1;
  }
  return kept.join('\n');
}

const PASSAGE_CHARS = 320;

/** Split a document into short passages, so a match points at an answer and not a whole file. */
function passagesOf(content) {
  const passages = [];
  let current = '';
  for (const line of String(content || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    for (let at = 0; at < line.length; at += PASSAGE_CHARS) {
      const piece = line.slice(at, at + PASSAGE_CHARS);
      if (current && current.length + piece.length + 1 > PASSAGE_CHARS) {
        passages.push(current);
        current = '';
      }
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) passages.push(current);
  return passages;
}

/**
 * The saved passage that most likely answers a message, or null. It must share the subject, not
 * just a common word: either the document's title matches, or most of what was asked does.
 */
export async function recallKnowledge(message, paths = getRuntimePaths()) {
  const said = keywords(message);
  if (said.length === 0 || said.length > 40) return null;
  await listKnowledge(paths);
  const docs = knowledgeDirCache.get(paths.knowledgeDir)?.fullDocs || [];
  let best = null;
  for (const doc of docs) {
    if (doc.name === 'MEMORY' || doc.name === 'LEARNED_FIXES') continue;
    // Kept on the cached document, so a large file is split once and not on every message.
    doc.titleWords ??= keywords(`${doc.title} ${doc.name}`);
    doc.passages ??= passagesOf(doc.content).map((text) => ({ text, words: keywords(text) }));
    const inTitle = said.filter((word) => hasWord(doc.titleWords, word)).length;
    for (const { text, words } of doc.passages) {
      const inBody = said.filter((word) => !hasWord(doc.titleWords, word) && hasWord(words, word)).length;
      const share = (inTitle + inBody) / said.length;
      if (share <= (inTitle > 0 ? 0.3 : 0.5)) continue;
      const score = inTitle * 3 + inBody * 2;
      if (!best || score > best.score) best = { name: doc.name, title: doc.title, text, score };
    }
  }
  return best;
}

const MAX_OLDER_MEMORIES = 3;

/**
 * Memories the excerpt had no room for that bear on a message. They must share a telling word,
 * one that few memories have: "sister" brings its line back, a word sixty lines use does not.
 */
export function olderMemories(message, content, maxChars) {
  const lines = memoryLines(content);
  const shown = memoryExcerpt(content, maxChars).split('\n').length;
  if (lines.length <= shown) return '';
  const said = keywords(message);
  if (said.length > 40) return '';
  const memories = lines.map((text, at) => ({ text, at, words: keywords(text) }));
  const telling = said.filter((word) => {
    const uses = memories.filter(({ words }) => hasWord(words, word)).length;
    return uses > 0 && uses <= MAX_OLDER_MEMORIES;
  });
  return memories
    .slice(0, -shown)
    .map((memory) => ({ ...memory, score: telling.filter((word) => hasWord(memory.words, word)).length }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .slice(0, MAX_OLDER_MEMORIES)
    .map(({ text }) => text.slice(0, PASSAGE_CHARS))
    .join('\n');
}

export async function deleteKnowledge(name, paths = getRuntimePaths()) {
  const safeName = sanitizeKnowledgeName(name);
  const fullPath = path.join(paths.knowledgeDir, `${safeName}.md`);
  try {
    await fs.unlink(fullPath);
    knowledgeDirCache.delete(paths.knowledgeDir);
    return true;
  } catch {
    return false;
  }
}

export async function resetLearnedFixes(paths = getRuntimePaths()) {
  await fs.mkdir(paths.knowledgeDir, { recursive: true });
  const fixesPath = path.join(paths.knowledgeDir, 'LEARNED_FIXES.md');
  const seededFixes = formatFrontmatter(
    {
      title: 'Self-Learned Mistake Prevention & Recovery Rules',
      tags: ['self-improvement', 'mistakes', 'auto-learned'],
    },
    DEFAULT_LEARNED_FIXES_BODY
  );
  await fs.writeFile(fixesPath, seededFixes, 'utf8');
  knowledgeDirCache.delete(paths.knowledgeDir);
  return readKnowledge('LEARNED_FIXES', paths);
}

export async function searchKnowledge(query, paths = getRuntimePaths()) {
  const terms = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return [];

  const docs = await listKnowledge(paths);
  const cached = knowledgeDirCache.get(paths.knowledgeDir);
  const fullDocs = Array.isArray(cached?.fullDocs)
    ? cached.fullDocs
    : await Promise.all(docs.map((doc) => readKnowledge(doc.name, paths)));
  const results = [];

  for (const full of fullDocs) {
    if (!full) continue;
    const haystack = `${full.title}\n${full.tags.join(' ')}\n${full.content}`.toLowerCase();
    let score = 0;
    let firstMatchIdx = -1;
    for (const term of terms) {
      const idx = haystack.indexOf(term);
      if (idx !== -1) {
        score += full.title.toLowerCase().includes(term) ? 3 : 1;
        const bodyIdx = full.content.toLowerCase().indexOf(term);
        if (firstMatchIdx === -1 && bodyIdx !== -1) firstMatchIdx = bodyIdx;
      }
    }
    if (score > 0) {
      const start = Math.max(0, firstMatchIdx - 60);
      const snippet = full.content.slice(start, start + 260).replace(/\s+/g, ' ').trim();
      results.push({ name: full.name, title: full.title, tags: full.tags, score, snippet });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, 8);
}
