import { spawn } from 'node:child_process';
import { expandUserPath, isFolder } from './safety.mjs';

/** The environment for commands the model starts, without the token to our own server. */
export function buildShellEnv({ AUTH_TOKEN: _token, ...baseEnv } = process.env) {
  const curPath = baseEnv.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
  const fullPath = curPath.includes('/opt/homebrew/bin')
    ? curPath
    : `/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:${curPath}`;
  return {
    ...baseEnv,
    PATH: fullPath,
    TERM: 'dumb',
  };
}

// How much of each output stream is passed on. Errors are usually at the end, so it gets more.
const KEEP_START = 12000;
const KEEP_END = 20000;

/** Collects output, keeping only its start and its end once it is too long. */
function keepEnds() {
  let start = '';
  let end = '';
  let leftOut = 0;
  return {
    add(text) {
      const room = KEEP_START - start.length;
      start += text.slice(0, room);
      end += text.slice(room);
      // Trimmed now and then rather than on every piece.
      if (end.length > KEEP_END * 2) {
        leftOut += end.length - KEEP_END;
        end = end.slice(-KEEP_END);
      }
    },
    text() {
      const extra = Math.max(0, end.length - KEEP_END);
      const gap = leftOut + extra;
      return (gap ? `${start}\n[... ${gap} characters left out ...]\n${end.slice(extra)}` : start + end).toWellFormed().trim();
    },
  };
}

/**
 * Execute a zsh command with streaming callbacks, timeout protection, and clean process-group teardown.
 */
export function runCommandTool({ command, cwd, timeout_ms = 60000, onStdout, onStderr, abortSignal }) {
  return new Promise((resolve) => {
    const resolvedCwd = cwd ? expandUserPath(cwd) : process.env.HOME || process.cwd();
    if (!isFolder(resolvedCwd)) {
      resolve({ ok: false, output: `Folder does not exist: ${resolvedCwd}. Check the cwd argument.` });
      return;
    }
    const child = spawn('/bin/zsh', ['-lc', command], {
      cwd: resolvedCwd,
      detached: true,
      env: buildShellEnv(process.env),
    });

    const stdout = keepEnds();
    const stderr = keepEnds();
    let settled = false;
    let forceKillTimer = null;

    const killGroup = (signal = 'SIGTERM') => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already exited
        }
      }
    };

    const timer = setTimeout(() => {
      killGroup('SIGTERM');
      forceKillTimer = setTimeout(() => killGroup('SIGKILL'), 1500);
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          output: `Command timed out after ${timeout_ms}ms.\nSTDOUT:\n${stdout.text()}\nSTDERR:\n${stderr.text()}`.trim(),
        });
      }
    }, Math.min(Math.max(1000, Number(timeout_ms) || 60000), 300000));

    const onAbort = () => {
      killGroup('SIGTERM');
      forceKillTimer = setTimeout(() => killGroup('SIGKILL'), 1000);
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      stdout.add(text);
      onStdout?.(text);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => {
      stderr.add(text);
      onStderr?.(text);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        resolve({ ok: false, output: `Failed to execute command: ${err.message}` });
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      const out = stdout.text();
      const err = stderr.text();
      const combined = [`Exit code: ${code}`, out ? `STDOUT:\n${out}` : '', err ? `STDERR:\n${err}` : '']
        .filter(Boolean)
        .join('\n\n');
      resolve({ ok: code === 0, output: combined });
    });
  });
}
