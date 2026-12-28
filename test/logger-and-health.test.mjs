import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLogger, redactLogMeta } from '../backend/logger.mjs';
import { createAgentServer } from '../backend/server.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

test('createLogger emits structured JSON lines, respects level threshold, and redacts secrets', () => {
  const entries = [];
  const log = createLogger('test-unit', {
    level: 'info',
    sink: (line) => entries.push(JSON.parse(line)),
  });

  log.debug('ignored-debug', { step: 1 });
  log.info('server-ready', {
    port: 3847,
    authToken: 'top-secret-token',
    nested: { apiKey: 'sk-live-secret', safe: 'visible' },
  });
  log.error('request-failed', { error: new Error('socket closed') });

  assert.equal(entries.length, 2);
  assert.equal(entries[0].level, 'info');
  assert.equal(entries[0].component, 'test-unit');
  assert.equal(entries[0].msg, 'server-ready');
  assert.equal(entries[0].port, 3847);
  assert.equal(entries[0].authToken, '[REDACTED]');
  assert.equal(entries[0].nested.apiKey, '[REDACTED]');
  assert.equal(entries[0].nested.safe, 'visible');
  assert.equal(entries[1].level, 'error');
  assert.equal(entries[1].error.message, 'socket closed');

  const circular = { token: 'abc' };
  circular.self = circular;
  const scrubbed = redactLogMeta(circular);
  assert.equal(scrubbed.token, '[REDACTED]');
  assert.equal(scrubbed.self, '[Circular]');
});

test('GET /health and HEAD /health respond without auth while /api/health stays protected', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-health-'));
  const paths = getRuntimePaths(tmpHome);
  const instance = createAgentServer({
    authToken: 'secret-health-token',
    paths,
    agendaNotifications: false,
    checkOllamaFn: async () => ({ running: false, models: [] }),
    collectMetricsFn: async () => ({ cpu: { usagePercent: 5 }, memory: { usedPercent: 40 } }),
  });

  const { port } = await instance.start(0);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'healthy');
    assert.equal(body.service, 'localgravity');
    assert.equal(body.version, '1.2.0');
    assert.equal(typeof body.uptimeSeconds, 'number');
    assert.equal('authToken' in body, false);

    const headRes = await fetch(`http://127.0.0.1:${port}/health`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);

    const metricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.json();
    assert.equal(metrics.status, 'ok');
    assert.equal(typeof metrics.uptime_sec, 'number');
    assert.equal(typeof metrics.memory_rss_bytes, 'number');
    assert.equal(typeof metrics.heap_used_bytes, 'number');
    assert.equal(metrics.pid, process.pid);
    assert.equal(metrics.node_version, process.version);

    const metricsHeadRes = await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'HEAD' });
    assert.equal(metricsHeadRes.status, 200);

    const unauthApi = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(unauthApi.status, 401);
  } finally {
    await instance.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
