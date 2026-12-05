import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { createAgentServer } from '../backend/server.mjs';

/**
 * A request target the WHATWG URL parser rejects (for example `//[`) used to throw
 * before the route handler's try block. Because the server disables requestTimeout
 * so long agent turns can stream, that socket then hung open forever with no reply.
 * The parser must answer such a request with 400 and keep serving.
 */
test('a malformed request target gets a 400 and the server keeps serving', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-bad-request-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'bad-request-token';
  const srv = createAgentServer({ authToken, paths, agendaNotifications: false });
  try {
    const { port } = await srv.start();
    const raw = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      let buf = '';
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('a malformed request target got no response'));
      }, 3000);
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
      });
      socket.on('close', () => {
        clearTimeout(timer);
        resolve(buf);
      });
      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.match(raw, /Bad Request/);

    const health = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'X-Auth-Token': authToken },
    });
    assert.equal(health.status, 200);
  } finally {
    await srv.stop();
  }
});