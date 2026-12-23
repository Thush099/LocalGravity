import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { checkOllamaHealth } from '../backend/providers/ollama.mjs';

test('a slow Ollama is still running, a closed one is not', async (t) => {
  let slow = false;
  const server = http.createServer((req, res) => {
    if (slow) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  assert.equal((await checkOllamaHealth(baseUrl)).running, true);

  slow = true;
  const busy = await checkOllamaHealth(baseUrl);
  assert.equal(busy.running, true, 'a busy Mac must not read as "Ollama stopped"');
  assert.deepEqual(busy.models.map(({ name }) => name), ['qwen3.5:4b']);

  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.equal((await checkOllamaHealth(baseUrl)).running, false);
});
