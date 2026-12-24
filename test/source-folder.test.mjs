import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { getRepoPath, getRuntimePaths } from '../backend/state/paths.mjs';

/** The instructions sent for a message, with the messages that came before it. */
async function instructionsFor(t, provider, userMessage, messages = []) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-source-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  let sent = '';
  await runAgentTurn({
    session: { id: 's', messages },
    userMessage,
    paths: getRuntimePaths(home),
    cwd: home,
    persistSession: false,
    providerConfig: { provider, model: 'test', apiKey: 'test', numCtx: 8192, safetyMode: 'ask' },
    chatFn: async (options) => {
      sent ||= JSON.stringify(options.messages);
      return { content: 'ok', toolCalls: [] };
    },
  });
  return sent;
}

for (const provider of ['ollama', 'openai']) {
  test(`the source folder is named only in chats about LocalGravity (${provider})`, async (t) => {
    const source = JSON.stringify(getRepoPath()).slice(1, -1);
    for (const text of ['Write my standup note and save it to a file', 'Fix the bug in my cart app and run the tests']) {
      const sent = await instructionsFor(t, provider, text);
      assert.ok(!sent.includes(source), `named for: ${text}`);
      assert.doesNotMatch(sent, /LocalGravity (?:source )?repo/);
    }
    for (const text of ['Add a new theme to LocalGravity', 'upgrade yourself with a new tool', 'change your own code so files open faster']) {
      assert.ok((await instructionsFor(t, provider, text)).includes(source), `missing for: ${text}`);
    }
    const earlier = [{ role: 'user', content: 'Add a new theme to LocalGravity' }, { role: 'assistant', content: 'Done.' }];
    assert.ok((await instructionsFor(t, provider, 'now write a test file for it', earlier)).includes(source), 'forgotten in a follow-up');
  });
}
