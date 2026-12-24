import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { expandUserPath } from './safety.mjs';

const execFileAsync = promisify(execFile);

// execFile passes arguments as an argv array with no shell, so commit messages and
// branch names containing $, backticks, or quotes stay literal text and can never
// become shell syntax.
export async function gitTool(args = {}, opts = {}) {
  const { action = 'status', directory, message, branch, remote, count = 20 } = args;
  try {
    const cwd = expandUserPath(directory || '.', opts.cwd);
    if (!fs.existsSync(cwd)) throw new Error(`Folder does not exist: ${cwd}. Check the directory argument.`);
    switch (action) {
      case 'status': {
        const { stdout } = await execFileAsync('git', ['status', '-s'], { cwd });
        const { stdout: branchOut } = await execFileAsync('git', ['branch', '--show-current'], { cwd });
        return { ok: true, branch: branchOut.trim(), status: stdout.trim() };
      }
      case 'diff': {
        const { stdout } = await execFileAsync('git', ['diff'], { cwd });
        return { ok: true, diff: stdout };
      }
      case 'log': {
        const { stdout } = await execFileAsync(
          'git',
          ['log', '-n', String(Number(count) || 20), '--oneline'],
          { cwd }
        );
        return { ok: true, log: stdout };
      }
      case 'commit': {
        if (!message) throw new Error('commit message is required');
        await execFileAsync('git', ['add', '-A'], { cwd });
        const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd });
        return { ok: true, result: stdout.trim() };
      }
      case 'branch': {
        if (branch) {
          const { stdout } = await execFileAsync('git', ['checkout', '-b', branch], { cwd });
          return { ok: true, result: stdout.trim() };
        }
        const { stdout } = await execFileAsync('git', ['branch', '-a'], { cwd });
        return { ok: true, branches: stdout.trim() };
      }
      default:
        throw new Error(`Unknown git action: ${action}`);
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
