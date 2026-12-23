import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt } from '../backend/agent/prompt.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

const now = new Date(2026, 11, 23, 17, 5);

test('every prompt shape tells the model what day it is', () => {
  for (const shape of [{ compact: true, hasTools: true }, { compact: true, hasTools: false }, { compact: false }]) {
    const prompt = buildSystemPrompt({ ...shape, now });
    assert.match(prompt, /Wednesday, 23 December 2026 \(2026-12-23\)/, JSON.stringify(shape));
  }
});

test('the clock is only included when asked for, so ordinary chats keep a stable prompt', () => {
  assert.doesNotMatch(buildSystemPrompt({ compact: true, now }), /17:05/);
  assert.match(buildSystemPrompt({ compact: true, now, includeClock: true }), /17:05/);
});

test('a reminder request gives the model the current time and a plain chat does not', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-date-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const promptFor = async (userMessage) => {
    let system = '';
    await runAgentTurn({
      session: { id: 's', messages: [] },
      userMessage,
      paths: getRuntimePaths(home),
      persistSession: false,
      providerConfig: { provider: 'ollama' },
      chatFn: async ({ messages }) => {
        system = messages[0].content;
        return { content: 'ok', toolCalls: [] };
      },
    });
    return system;
  };
  assert.match(await promptFor('remind me to call mum at 5'), /The time is \d{2}:\d{2}/);
  assert.doesNotMatch(await promptFor('Explain closures in one sentence'), /The time is/);
});
