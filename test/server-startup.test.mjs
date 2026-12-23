import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const OFFLINE = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("offline")}';

/** Start the real server the way the Mac app does, but offline and with a throwaway home. */
function startServer(home, port) {
  const child = spawn(process.execPath, ['--import', OFFLINE, path.resolve('backend/server.mjs')], {
    env: {
      ...process.env,
      HOME: home,
      LOCALGRAVITY_HOME: home,
      LOCALGRAVITY_PARENT_PID: String(process.pid),
      AUTH_TOKEN: 'startup-test',
      PORT: String(port),
    },
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => (out.stdout += chunk));
  child.stderr.on('data', (chunk) => (out.stderr += chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
  const closed = once(child, 'close').then(([code]) => {
    clearTimeout(timer);
    return code;
  });
  return { child, out, closed };
}

test('a busy port falls back to a free one instead of failing', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-startup-'));
  // Any provider but Ollama, so that the server does not try to start it.
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ provider: 'custom' }));
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const busy = blocker.address().port;
  const { child, out, closed } = startServer(home, busy);
  try {
    while (!out.stdout.includes('\n') && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const port = Number(/^READY:(\d+)\n/.exec(out.stdout)?.[1]);
    assert.ok(port > 0, `no READY line: ${out.stderr}`);
    assert.notEqual(port, busy);
    child.stdin.end();
    assert.equal(await closed, 0, 'it still stops with the app');
  } finally {
    child.kill('SIGKILL');
    blocker.close();
    await closed;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a server that cannot start says why and exits, so the app can show the error', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-startup-'));
  const home = path.join(folder, 'a-file');
  await fs.writeFile(home, '');
  try {
    const { out, closed } = startServer(home, 0);
    assert.equal(await closed, 1);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, /could not start[^]*(ENOTDIR|EEXIST)/);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
