import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expandUserPath } from './safety.mjs';

const execFileAsync = promisify(execFile);

// macOS `textutil` converts these to plain text without any third-party dependency.
const TEXTUTIL_EXTS = new Set(['docx', 'doc', 'odt', 'rtf', 'rtfd', 'html', 'htm', 'webarchive', 'wordml']);
const PLAIN_EXTS = new Set([
  'txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'jsonl',
  'xml', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'toml', 'rtf.txt',
]);
const SUPPORTED_LABEL = [...TEXTUTIL_EXTS, ...PLAIN_EXTS, 'pdf (needs poppler)'].join(', ');

async function runTextutil(file) {
  const { stdout } = await execFileAsync('textutil', ['-convert', 'txt', '-stdout', file], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 20000,
  });
  return stdout;
}

// How far into extracted output we scan for binary markers, and the share of
// control characters that means "this is not text" rather than "this is noisy text".
const BINARY_SAMPLE_CHARS = 4096;
const MAX_CONTROL_RATIO = 0.1;

/**
 * True when extracted output is really binary data wearing a text costume: an
 * embedded NUL byte, or more than 10% control characters (tab, newline and CR
 * excepted). textutil happily "converts" a PNG or a corrupt archive and exits 0
 * with NUL-filled mojibake, so every extraction path is checked before the model
 * ever sees the result.
 */
export function looksBinary(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const sample = text.slice(0, BINARY_SAMPLE_CHARS);
  if (sample.includes('\u0000')) return true;
  let controls = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) controls += 1;
  }
  return controls / sample.length > MAX_CONTROL_RATIO;
}

// Plain-text reads are bounded so a multi-gigabyte log cannot be slurped into memory
// just to show its first `max_chars`. Files up to this size are read whole, so the
// note can still count every character; larger files only get a prefix with room for
// `limit` UTF-8 characters (4 bytes each).
const FULL_READ_LIMIT_BYTES = 8 * 1024 * 1024;

async function readPlainText(file, st, limit) {
  if (st.size <= FULL_READ_LIMIT_BYTES) {
    return { text: await fs.readFile(file, 'utf8'), truncatedRead: false };
  }
  const maxBytes = Math.max(limit * 4, 4096);
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), truncatedRead: true };
  } finally {
    await handle.close();
  }
}

/**
 * Extract readable text from a document (Word, RTF, ODT, HTML, webarchive, plain
 * text, and PDF when a local extractor is available). read_file only handles UTF-8
 * text, so this fills the gap for binary/word-processor documents.
 */
export async function readDocumentTool({ path: docPath, max_chars = 12000 }, opts = {}) {
  if (!String(docPath || '').trim()) {
    return { ok: false, output: 'read_document needs a file path. Retry with {path: "/absolute/path/to/file"}.' };
  }
  const resolved = expandUserPath(String(docPath || ''), opts.cwd);

  let st;
  try {
    st = await fs.stat(resolved);
  } catch {
    return { ok: false, output: `File not found: ${resolved}` };
  }
  if (st.isDirectory()) {
    return { ok: false, output: `That path is a folder, not a document: ${resolved}` };
  }

  const limit = Math.min(Math.max(Number(max_chars) || 12000, 200), 60000);
  const ext = path.extname(resolved).slice(1).toLowerCase();

  let text;
  let truncatedRead = false;
  if (PLAIN_EXTS.has(ext)) {
    ({ text, truncatedRead } = await readPlainText(resolved, st, limit));
  } else if (ext === 'pdf') {
    // PDF text extraction needs an external extractor; use poppler's pdftotext when present.
    try {
      const { stdout } = await execFileAsync('pdftotext', ['-layout', resolved, '-'], {
        maxBuffer: 8 * 1024 * 1024,
        timeout: 25000,
      });
      text = stdout;
    } catch {
      return {
        ok: false,
        output: `PDF text extraction needs \`pdftotext\` (install with \`brew install poppler\`), which is not available here. Currently supported: ${SUPPORTED_LABEL}.`,
      };
    }
  } else if (TEXTUTIL_EXTS.has(ext) || ext === '') {
    try {
      text = await runTextutil(resolved);
    } catch (err) {
      return { ok: false, output: `Could not extract text from ${resolved}: ${err.message}` };
    }
  } else {
    // Unknown extension: try textutil first, fall back to a plain read.
    try {
      text = await runTextutil(resolved);
    } catch {
      try {
        ({ text, truncatedRead } = await readPlainText(resolved, st, limit));
      } catch {
        return { ok: false, output: `Unsupported document type ".${ext}". Supported: ${SUPPORTED_LABEL}.` };
      }
    }
  }

  if (looksBinary(text)) {
    return {
      ok: false,
      output: `That file is not readable text: ${resolved} looks like binary data (or a corrupt document), not a document. Supported: ${SUPPORTED_LABEL}.`,
    };
  }

  const cleaned = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
  let trimmed = cleaned;
  if (cleaned.length > limit) {
    trimmed = `${cleaned.slice(0, limit)}\n… (truncated; document has ${cleaned.length} characters)`;
  }
  if (truncatedRead) {
    // The read stopped at the prefix, so `cleaned.length` is only a lower bound.
    trimmed = `${cleaned.slice(0, limit)}\n… (truncated; document has more than ${cleaned.length} characters)`;
  }

  return {
    ok: true,
    output: `Document: ${resolved} (${st.size} bytes, extracted ${cleaned.length} characters)\n\n${trimmed}`,
  };
}
