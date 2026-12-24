import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactConversation } from '../backend/agent/compactor.mjs';
import { compactToolDefinitions, selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import {
  buildPromptCorpus,
  buildSyntheticSession,
  formatBenchReport,
  measureCompactionSavings,
  measureSelectionLatency,
  measureToolSchemaTokens,
  runBenchmarks,
} from '../scripts/bench.mjs';

// ---- Benchmark harness correctness ----

test('bench: tool schema savings preserve every tool while shrinking the payload', () => {
  const metrics = measureToolSchemaTokens();
  assert.equal(metrics.tools, TOOL_DEFINITIONS.length);
  assert.ok(metrics.fullTokens > 0);
  assert.ok(metrics.compactTokens > 0 && metrics.compactTokens < metrics.fullTokens);
  assert.equal(metrics.savedTokens, metrics.fullTokens - metrics.compactTokens);
  assert.ok(metrics.savedPct > 0 && metrics.savedPct < 100);
  const compacted = compactToolDefinitions(TOOL_DEFINITIONS);
  assert.deepEqual(
    compacted.map((t) => t.function.name),
    TOOL_DEFINITIONS.map((t) => t.function.name)
  );
});

test('bench: compaction savings report a real token reduction on a long session', async () => {
  const messages = buildSyntheticSession(200);
  const metrics = await measureCompactionSavings({ messages, numCtx: 16384 });
  assert.equal(metrics.messages, 401);
  assert.equal(metrics.compacted, true);
  assert.ok(metrics.tokensBefore > metrics.tokensAfter);
  assert.ok(metrics.savedPct > 0);
  assert.ok(Number.isFinite(metrics.elapsedMs) && metrics.elapsedMs >= 0);
});

test('bench: selection latency measurement covers the whole corpus', () => {
  const prompts = buildPromptCorpus();
  const metrics = measureSelectionLatency({ iterations: 5 });
  assert.equal(metrics.prompts, prompts.length);
  assert.equal(metrics.runs, prompts.length * 5);
  assert.ok(metrics.avgMs >= 0 && metrics.maxMs >= metrics.avgMs && metrics.avgMs >= metrics.minMs);
  assert.ok(metrics.avgSelectedTools >= 0 && metrics.maxSelectedTools >= 0);
});

test('bench: runBenchmarks returns a complete, sane result and report', async () => {
  const results = await runBenchmarks();
  for (const section of ['schema', 'compaction', 'selection']) {
    assert.ok(results[section], `missing ${section} section`);
  }
  assert.equal(results.schema.tools, TOOL_DEFINITIONS.length);
  assert.ok(results.compaction.compacted);
  assert.equal(results.selection.runs, results.selection.prompts * results.selection.iterations);
  const report = formatBenchReport(results);
  for (const heading of ['Token efficiency', 'Pipeline latency', 'tool selection', 'compaction']) {
    assert.ok(report.includes(heading), `report missing "${heading}"`);
  }
});

// ---- Compactor stress ----

test('compactor keeps a huge session under the context budget and preserves the anchors', async () => {
  const systemMessage = { role: 'system', content: 'You are LocalGravity, a macOS command center.' };
  const messages = [systemMessage, ...buildSyntheticSession(400)];
  const result = await compactConversation(messages, {
    numCtx: 16384,
    summarizeFn: async () => 'Earlier work summary.',
  });
  assert.equal(result.compacted, true);
  assert.ok(result.tokensAfter < 16384);
  assert.ok(result.tokensAfter < result.tokensBefore);
  assert.equal(result.messages[0], systemMessage);
  assert.ok(result.messages.some((m) => m.isCompactionSummary));
  // The freshest exchange must survive untouched so the model still sees the open task.
  assert.equal(result.messages.at(-2).content, messages.at(-2).content);
  assert.equal(result.messages.at(-1).content, messages.at(-1).content);
});

test('compaction is stable when repeated on an already-compacted session', async () => {
  const messages = buildSyntheticSession(300);
  const first = await compactConversation(messages, {
    numCtx: 16384,
    summarizeFn: async () => 'Earlier work summary.',
  });
  assert.equal(first.compacted, true);
  const second = await compactConversation(first.messages, {
    numCtx: 16384,
    summarizeFn: async () => 'Earlier work summary.',
  });
  assert.equal(second.compacted, false);
  assert.equal(second.messages.length, first.messages.length);
});

test('compaction falls back to an excerpt summary when summarizing fails', async () => {
  const result = await compactConversation(buildSyntheticSession(100), {
    numCtx: 16384,
    summarizeFn: async () => {
      throw new Error('summarizer down');
    },
  });
  assert.equal(result.compacted, true);
  assert.ok(result.summary.length > 0);
  assert.ok(result.tokensAfter < result.tokensBefore);
});

// ---- Tool-selector stress ----

test('tool selection stays deterministic and in-catalog across 500+ prompt runs', () => {
  const catalog = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));
  const prompts = buildPromptCorpus();
  const rounds = Math.ceil(500 / prompts.length);
  let runs = 0;
  for (let round = 0; round < rounds; round += 1) {
    for (const prompt of prompts) {
      runs += 1;
      const selected = selectToolsForTurn(TOOL_DEFINITIONS, { provider: 'ollama', userMessage: prompt });
      const names = selected.map((t) => t.function.name);
      assert.equal(new Set(names).size, names.length, `duplicate tools for: ${prompt}`);
      for (const name of names) assert.ok(catalog.has(name), `unknown tool ${name} for: ${prompt}`);
      const again = selectToolsForTurn(TOOL_DEFINITIONS, { provider: 'ollama', userMessage: prompt });
      assert.deepEqual(again.map((t) => t.function.name), names, `non-deterministic selection for: ${prompt}`);
    }
  }
  assert.ok(runs >= 500, 'the stress loop should cover at least 500 selections');
});

test('pure text transforms stay tool-free at scale', () => {
  const prompts = buildPromptCorpus().filter((p) => /^(Summarize my clipboard|Rewrite|Humanize)/.test(p));
  assert.ok(prompts.length >= 3);
  for (let i = 0; i < 50; i += 1) {
    for (const prompt of prompts) {
      const selected = selectToolsForTurn(TOOL_DEFINITIONS, { provider: 'ollama', userMessage: prompt });
      assert.equal(selected.length, 0, `tools leaked into a text transform: ${prompt}`);
    }
  }
});

test('compacting 60 verbose tool schemas preserves names, required fields, and param types', () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `Tool number ${i}. ${'Verbose prose that no small model needs to read. '.repeat(8)}`,
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: `The target path for tool ${i}. ${'Extra padding text. '.repeat(6)}` },
          count: { type: 'number' },
        },
      },
    },
  }));
  const compacted = compactToolDefinitions(tools);
  assert.equal(compacted.length, tools.length);
  for (const [i, tool] of compacted.entries()) {
    assert.equal(tool.function.name, `tool_${i}`);
    assert.deepEqual(tool.function.parameters.required, ['path']);
    assert.equal(tool.function.parameters.properties.path.type, 'string');
    assert.equal(tool.function.parameters.properties.count.type, 'number');
  }
  assert.ok(
    JSON.stringify(compacted).length < JSON.stringify(tools).length,
    'compact schemas must be smaller than the originals'
  );
});

// ---- Agent-loop stress ----

test('the agent loop terminates cleanly across repeated tool-using turns', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-stress-loop-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpRoot);
  // Distinct probe files per step: the loop breaker (rightly) refuses an identical
  // repeated tool call within a turn, so a realistic multi-step turn varies its targets.
  const probePaths = [];
  for (let i = 0; i < 3; i += 1) {
    const probePath = path.join(tmpRoot, `probe-${i}.txt`);
    await fs.writeFile(probePath, `probe ${i} contents for the stress run`);
    probePaths.push(probePath);
  }

  const turns = 6;
  const stepsPerTurn = 3;
  let chatCalls = 0;
  const events = [];
  const session = { id: 'stress-loop', title: 'Stress loop', messages: [] };

  for (let turn = 0; turn < turns; turn += 1) {
    let step = 0;
    const result = await runAgentTurn({
      session,
      userMessage: `Stress turn ${turn}: inspect the probe file.`,
      paths,
      cwd: tmpRoot,
      providerConfig: { provider: 'ollama', model: 'qwen3.5:9b', safetyMode: 'auto' },
      persistSession: false,
      chatFn: async () => {
        chatCalls += 1;
        step += 1;
        if (step < stepsPerTurn) {
          return {
            content: `Inspecting (step ${step}).`,
            toolCalls: [{ id: `stress-${turn}-${step}`, name: 'read_file', arguments: { path: probePaths[step] } }],
          };
        }
        return { content: `Turn ${turn} complete after ${stepsPerTurn} steps.`, toolCalls: [] };
      },
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.status, 'completed', `turn ${turn} did not complete`);
  }

  assert.equal(chatCalls, turns * stepsPerTurn);
  const toolResults = events.filter((e) => e.type === 'tool_result' && e.name === 'read_file');
  assert.equal(toolResults.length, turns * (stepsPerTurn - 1));
  assert.ok(toolResults.every((e) => e.ok));
  const finalMessage = session.messages.at(-1);
  assert.equal(finalMessage.role, 'assistant');
  assert.match(finalMessage.content, new RegExp(`Turn ${turns - 1} complete`));
  assert.ok(session.messages.length >= turns * 2, 'each turn should leave its trace in the session');
});
