import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { expandUserPath } from './safety.mjs';

const execFileAsync = promisify(execFile);

// execFile passes arguments as an argv array with no shell, so a db path or SQL query
// containing $, backticks, or quotes stays literal text and can never become shell syntax.
export async function sqliteTool(args = {}, opts = {}) {
  const { db_path, query } = args;
  if (!db_path || !query) {
    return { ok: false, error: 'db_path and query are required' };
  }
  try {
    const resolvedPath = expandUserPath(db_path, opts.cwd);
    // sqlite3 runs the whole SQL argument as a script, so multi-statement queries still work.
    const { stdout } = await execFileAsync('sqlite3', ['-json', resolvedPath, query]);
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
