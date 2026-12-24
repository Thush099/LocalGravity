import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandUserPath } from './safety.mjs';

const execFileAsync = promisify(execFile);

/**
 * Whether a query only reads: one SELECT, WITH, EXPLAIN or PRAGMA lookup, and no dot-command.
 * The safety gate lets these run without asking, and the tool then opens the database
 * read-only, so a wrong answer here fails instead of changing anything.
 */
export function isReadOnlyQuery(query) {
  const sql = String(query || '').trim().replace(/;$/, '');
  if (sql.includes(';')) return false;
  if (/^pragma\b/i.test(sql)) return !sql.includes('=');
  if (/^(?:with|explain)\b/i.test(sql)) return !/\b(?:insert|update|delete|replace|create|drop|alter)\b/i.test(sql);
  return /^select\b/i.test(sql);
}

// execFile passes arguments as an argv array with no shell, so a db path or SQL query
// containing $, backticks, or quotes stays literal text and can never become shell syntax.
export async function sqliteTool(args = {}, opts = {}) {
  const { db_path, query } = args;
  if (!db_path || !query) {
    return { ok: false, error: 'db_path and query are required' };
  }
  try {
    const resolvedPath = expandUserPath(db_path, opts.cwd);
    // Safe mode turns off everything that reaches beyond the database, such as readfile().
    const readOnly = isReadOnlyQuery(query) ? ['-readonly', '-safe'] : [];
    // sqlite3 runs the whole SQL argument as a script, so multi-statement queries still work.
    const { stdout } = await execFileAsync('sqlite3', [...readOnly, '-json', resolvedPath, query]);
    let data = [];
    try {
      data = JSON.parse(stdout || '[]');
    } catch {
      data = stdout.trim();
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
