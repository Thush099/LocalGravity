import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// execFile passes arguments as an argv array with no shell, so container ids
// containing $, backticks, or quotes stay literal text and can never become
// shell syntax.
export async function dockerTool(args = {}) {
  const { action = 'ps', container_id, lines = 50 } = args;
  try {
    switch (action) {
      case 'ps': {
        const { stdout } = await execFileAsync('docker', ['ps', '-a', '--format', '{{json .}}']);
        const containers = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        return { ok: true, containers };
      }
      case 'logs': {
        if (!container_id) throw new Error('container_id is required for logs');
        const { stdout } = await execFileAsync('docker', ['logs', '--tail', String(Number(lines) || 50), container_id]);
        return { ok: true, logs: stdout };
      }
      case 'stats': {
        const { stdout } = await execFileAsync('docker', ['stats', '--no-stream', '--format', '{{json .}}']);
        const stats = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        return { ok: true, stats };
      }
      default:
        throw new Error(`Unknown docker action: ${action}`);
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
