import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_ANSWER_STYLES,
  ALLOWED_THINKING_MODES,
  buildAnswerStyleBlueprint,
  classifyQueryIntent,
  resolveEffectiveThinking,
  selectSamplingOptions,
} from '../backend/agent/query-intelligence.mjs';
import { buildSystemPrompt, buildTurnContext } from '../backend/agent/prompt.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { normalizeToolCall } from '../backend/agent/self-improver.mjs';
import { selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { streamOllamaChat } from '../backend/providers/ollama.mjs';
import { streamAnthropicChat } from '../backend/providers/anthropic.mjs';
import { streamOpenAIChat } from '../backend/providers/openai-compat.mjs';
import { createAgentServer } from '../backend/server.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { runSwarmTasks, swarmTasksTool } from '../backend/tools/agent-tool.mjs';
import { TOOL_DEFINITIONS, evaluateToolSafety, generateToolPreview } from '../backend/tools/registry.mjs';

function makeStreamResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status });
}

test('classifyQueryIntent classifies empty input, brevity overrides, all 5 intents, engineer mode, and auto-think thresholds', () => {
  assert.deepEqual([...ALLOWED_THINKING_MODES], ['off', 'auto', 'on']);
  assert.deepEqual([...ALLOWED_ANSWER_STYLES], ['adaptive', 'concise', 'detailed']);

  assert.deepEqual(classifyQueryIntent(''), { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false });
  assert.deepEqual(classifyQueryIntent(null), { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false });
  assert.deepEqual(classifyQueryIntent(undefined), { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false });

  // Explicit brevity always collapses to quick_fact with zero auto-think
  for (const shortPrompt of [
    'Compare Redis vs Postgres in two bullets',
    'Explain closures in one sentence',
    'Give me just the command to check disk usage',
    'Is TCP ordered? Yes or no',
    'TL;DR on why my Docker container keeps crashing',
  ]) {
    assert.deepEqual(classifyQueryIntent(shortPrompt), {
      intent: 'quick_fact',
      complexity: 'low',
      shouldAutoThink: false,
    }, shortPrompt);
  }

  // Intent categories
  assert.deepEqual(classifyQueryIntent('hi'), {
    intent: 'quick_fact',
    complexity: 'low',
    shouldAutoThink: false,
  });
  assert.deepEqual(classifyQueryIntent('What is the capital of France?'), {
    intent: 'quick_fact',
    complexity: 'low',
    shouldAutoThink: false,
  });

  const shortComparison = classifyQueryIntent('Redis vs Postgres for caching');
  assert.equal(shortComparison.intent, 'comparison');
  assert.equal(shortComparison.complexity, 'medium');
  assert.equal(shortComparison.shouldAutoThink, false);

  const deepComparison = classifyQueryIntent(
    'Compare Redis vs Postgres for a multi-region session store with strict failover requirements'
  );
  assert.equal(deepComparison.intent, 'comparison');
  assert.equal(deepComparison.complexity, 'high');
  assert.equal(deepComparison.shouldAutoThink, true);

  const codeIntent = classifyQueryIntent('Implement a debounced React hook for search inputs');
  assert.equal(codeIntent.intent, 'code_engineering');
  assert.equal(codeIntent.shouldAutoThink, false);

  const fencedCode = classifyQueryIntent('Review this:\n```js\nconst x = 1;\n```');
  assert.equal(fencedCode.intent, 'code_engineering');

  const engineerMode = classifyQueryIntent('How should I organize app state across tabs?', { mode: 'engineer' });
  assert.equal(engineerMode.intent, 'code_engineering');
  assert.equal(
    classifyQueryIntent('hello', { mode: 'engineer' }).intent,
    'quick_fact',
    'trivial greetings stay quick_fact even in engineer mode'
  );

  const shortTrouble = classifyQueryIntent('My build is failing');
  assert.equal(shortTrouble.intent, 'troubleshooting');
  assert.equal(shortTrouble.shouldAutoThink, false);

  const deepTrouble = classifyQueryIntent(
    'Find the root cause of why our Node worker crashes under heavy concurrent load'
  );
  assert.equal(deepTrouble.intent, 'troubleshooting');
  assert.equal(deepTrouble.complexity, 'high');
  assert.equal(deepTrouble.shouldAutoThink, true);

  const explainSimple = classifyQueryIntent('How does DNS work?');
  assert.equal(explainSimple.intent, 'how_to_explain');
  assert.equal(explainSimple.complexity, 'medium');
  assert.equal(explainSimple.shouldAutoThink, false);

  const explainDeep = classifyQueryIntent('Explain the architecture of Kubernetes step-by-step');
  assert.equal(explainDeep.intent, 'how_to_explain');
  assert.equal(explainDeep.complexity, 'high');
  assert.equal(explainDeep.shouldAutoThink, true);
});

test('buildAnswerStyleBlueprint emits zero overhead for quick_fact and tailored blueprints otherwise', () => {
  assert.equal(buildAnswerStyleBlueprint({ intent: 'quick_fact' }, { answerStyle: 'adaptive' }), '');
  assert.match(buildAnswerStyleBlueprint({ intent: 'comparison' }, { answerStyle: 'concise' }), /ultra-concise/i);
  assert.match(
    buildAnswerStyleBlueprint({ intent: 'quick_fact' }, { answerStyle: 'detailed' }),
    /1-2 sentence core answer/i
  );
  assert.match(
    buildAnswerStyleBlueprint({ intent: 'comparison' }, { answerStyle: 'adaptive' }),
    /Markdown table.*\| Aspect \| Option A \| Option B \|/
  );
  assert.match(
    buildAnswerStyleBlueprint({ intent: 'code_engineering' }, { answerStyle: 'adaptive' }),
    /runnable fenced code/i
  );
  assert.match(
    buildAnswerStyleBlueprint({ intent: 'troubleshooting' }, { answerStyle: 'adaptive' }),
    /Fix & verify/i
  );
  assert.match(
    buildAnswerStyleBlueprint({ intent: 'how_to_explain' }, { answerStyle: 'adaptive' }),
    /\[!TIP\]/
  );
});

test('resolveEffectiveThinking handles off/auto/on and legacy boolean fallback', () => {
  assert.equal(resolveEffectiveThinking({ thinkingMode: 'on', thinking: false }, { shouldAutoThink: false }), true);
  assert.equal(resolveEffectiveThinking({ thinkingMode: 'off', thinking: true }, { shouldAutoThink: true }), false);
  assert.equal(resolveEffectiveThinking({ thinkingMode: 'auto' }, { shouldAutoThink: true }), true);
  assert.equal(resolveEffectiveThinking({ thinkingMode: 'auto' }, { shouldAutoThink: false }), false);
  assert.equal(resolveEffectiveThinking({ thinking: true }, { shouldAutoThink: false }), true);
  assert.equal(resolveEffectiveThinking({ thinking: false }, { shouldAutoThink: true }), false);
  assert.equal(resolveEffectiveThinking({}, null), false);
});

test('selectSamplingOptions differentiates tool turns, code/troubleshooting, explanations, and default', () => {
  assert.deepEqual(selectSamplingOptions({ intent: 'how_to_explain', hasTools: true }), {
    temperature: 0.15,
    top_p: 0.9,
    repeat_penalty: 1.05,
  });
  assert.deepEqual(selectSamplingOptions({ intent: 'code_engineering', hasTools: false }), {
    temperature: 0.2,
    top_p: 0.9,
    repeat_penalty: 1.05,
  });
  assert.deepEqual(selectSamplingOptions({ intent: 'troubleshooting', hasTools: false }), {
    temperature: 0.2,
    top_p: 0.9,
    repeat_penalty: 1.05,
  });
  assert.deepEqual(selectSamplingOptions({ intent: 'comparison', hasTools: false }), {
    temperature: 0.35,
    top_p: 0.92,
    repeat_penalty: 1.08,
  });
  assert.deepEqual(selectSamplingOptions({ intent: 'how_to_explain', hasTools: false }), {
    temperature: 0.35,
    top_p: 0.92,
    repeat_penalty: 1.08,
  });
  assert.deepEqual(selectSamplingOptions({ intent: 'quick_fact', hasTools: false }), {
    temperature: 0.25,
    top_p: 0.9,
    repeat_penalty: 1.05,
  });
});

test('buildTurnContext includes answerGuidance only when non-empty', () => {
  assert.equal(buildTurnContext({ answerGuidance: '' }), '');
  const ctx = buildTurnContext({ answerGuidance: 'Answer format: Use a table.' });
  assert.match(ctx, /^\[Added by LocalGravity\]/);
  assert.match(ctx, /Answer format: Use a table\./);
});

test('runSwarmTasks enforces concurrency limit, preserves order, caps at 4, and isolates failures', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const delays = [50, 20, 40, 10, 5];

  const { results, elapsedMs } = await runSwarmTasks({
    tasks: [
      'first task',
      { task: 'second task', role: 'Researcher', mode: 'researcher' },
      { task: 'third task', role: 'Verifier' },
      { task: 'fourth task', role: 'Coder', mode: 'engineer' },
      'fifth task should be capped',
    ],
    maxConcurrency: 2,
    runSubTask: async ({ index, task }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, delays[index] || 10));
      inFlight -= 1;
      if (index === 2) throw new Error('boom on agent 3');
      return `done:${task}`;
    },
  });

  assert.equal(maxInFlight, 2, `max concurrency should stay <= 2, saw ${maxInFlight}`);
  assert.equal(results.length, 4, 'caps at 4 tasks');
  assert.deepEqual(
    results.map((r) => r.index),
    [0, 1, 2, 3],
    'preserves input order even when tasks finish out of order'
  );
  assert.equal(results[0].role, 'Agent 1');
  assert.equal(results[0].ok, true);
  assert.equal(results[0].text, 'done:first task');
  assert.equal(results[1].role, 'Researcher');
  assert.equal(results[1].mode, 'researcher');
  assert.equal(results[2].ok, false);
  assert.equal(results[2].error, 'boom on agent 3');
  assert.equal(results[3].ok, true);
  assert.equal(results[3].text, 'done:fourth task');
  assert.ok(elapsedMs >= 0);

  await assert.rejects(() => runSwarmTasks({ tasks: ['   ', { task: '' }], runSubTask: async () => 'x' }));
});

test('swarmTasksTool adapts concurrency for local vs cloud, formats Markdown report, and handles all-failed', async () => {
  const seenLocalMax = { inFlight: 0, max: 0 };
  const localOut = await swarmTasksTool(
    { tasks: [{ task: 'a', role: 'Alpha' }, { task: 'b', role: 'Beta' }, { task: 'c', role: 'Gamma' }] },
    { providerConfig: { provider: 'ollama' } },
    {
      runSubTask: async ({ task }) => {
        seenLocalMax.inFlight += 1;
        seenLocalMax.max = Math.max(seenLocalMax.max, seenLocalMax.inFlight);
        await new Promise((r) => setTimeout(r, 30));
        seenLocalMax.inFlight -= 1;
        return `Result for ${task}`;
      },
    }
  );
  assert.equal(localOut.ok, true);
  assert.equal(seenLocalMax.max, 2);
  assert.match(localOut.output, /2\/3|3\/3/);
  assert.match(localOut.output, /### Agent 1 \(Alpha\)\nResult for a/);
  assert.match(localOut.output, /### Agent 3 \(Gamma\)\nResult for c/);

  const seenCloudMax = { inFlight: 0, max: 0 };
  const cloudOut = await swarmTasksTool(
    { tasks: ['a', 'b', 'c', 'd'] },
    { providerConfig: { provider: 'anthropic' } },
    {
      runSubTask: async ({ task }) => {
        seenCloudMax.inFlight += 1;
        seenCloudMax.max = Math.max(seenCloudMax.max, seenCloudMax.inFlight);
        await new Promise((r) => setTimeout(r, 40));
        seenCloudMax.inFlight -= 1;
        return `Cloud ${task}`;
      },
    }
  );
  assert.equal(cloudOut.ok, true);
  assert.equal(seenCloudMax.max, 4);

  const allFailed = await swarmTasksTool(
    { tasks: ['x', 'y'] },
    { providerConfig: { provider: 'ollama' } },
    { runSubTask: async () => { throw new Error('offline'); } }
  );
  assert.equal(allFailed.ok, false);
  assert.match(allFailed.error, /All 2 swarm sub-tasks failed/);
  assert.match(allFailed.output, /Failed: offline/);
});

test('swarm_tasks safety, preview, alias normalization, and tool-selector routing work cleanly', async () => {
  assert.equal(TOOL_DEFINITIONS.length, 50);
  const swarmDef = TOOL_DEFINITIONS.find((t) => t.function.name === 'swarm_tasks');
  assert.ok(swarmDef);
  assert.deepEqual(swarmDef.function.parameters.required, ['tasks']);

  assert.equal(
    evaluateToolSafety(
      { name: 'swarm_tasks', args: { provider: 'openai', tasks: ['a'] } },
      { provider: 'ollama', safetyMode: 'auto' }
    ).decision,
    'ask'
  );
  assert.equal(
    evaluateToolSafety(
      { name: 'swarm_tasks', args: { tasks: [{ task: 'a', provider: 'anthropic' }] } },
      { provider: 'ollama', safetyMode: 'auto' }
    ).decision,
    'ask'
  );
  assert.equal(
    evaluateToolSafety(
      { name: 'swarm_tasks', args: { tasks: [{ task: 'a', provider: 'anthropic' }] } },
      { provider: 'ollama', isHeadless: true, allowAutoRun: true }
    ).decision,
    'block'
  );
  assert.equal(
    evaluateToolSafety(
      { name: 'swarm_tasks', args: { tasks: ['a', 'b'] } },
      { provider: 'ollama', safetyMode: 'auto' }
    ).decision,
    'allow'
  );

  const preview = await generateToolPreview({
    name: 'swarm_tasks',
    args: { tasks: ['plain task', { role: 'Auditor', task: 'check logs' }] },
  });
  assert.equal(preview, '1. [Agent 1] plain task\n2. [Auditor] check logs');

  const norm = normalizeToolCall({ id: 's1', name: 'fan_out', arguments: { subtasks: ['a', 'b'] } });
  assert.equal(norm.name, 'swarm_tasks');
  assert.deepEqual(norm.arguments.tasks, ['a', 'b']);

  const selected = selectToolsForTurn(TOOL_DEFINITIONS, {
    provider: 'ollama',
    userMessage: 'Run parallel agents to research this from multiple angles',
  }).map((t) => t.function.name);
  assert.ok(selected.includes('swarm_tasks'));
});

test('runAgentTurn injects answer blueprint in turn context and forwards dynamic thinking and sampling', async (t) => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-qi-loop-'));
  t.after(() => fs.rm(tmpHome, { recursive: true, force: true }));
  const paths = getRuntimePaths(tmpHome);

  const captureCall = async (userMessage, providerConfig = {}) => {
    let captured = null;
    await runAgentTurn({
      session: { id: 'qi-sess', messages: [] },
      userMessage,
      paths,
      persistSession: false,
      providerConfig: { provider: 'ollama', thinkingMode: 'auto', answerStyle: 'adaptive', ...providerConfig },
      chatFn: async (req) => {
        captured = req;
        return { content: 'ok', toolCalls: [] };
      },
    });
    return captured;
  };

  const quick = await captureCall('What is the capital of Japan?');
  assert.equal(quick.thinking, false);
  assert.deepEqual(quick.sampling, { temperature: 0.25, top_p: 0.9, repeat_penalty: 1.05 });
  assert.doesNotMatch(quick.messages[0].content, /Answer format:/);
  assert.equal(quick.messages.at(-1).content, 'What is the capital of Japan?');
  const compactWithoutMemory = buildSystemPrompt({ compact: true, hasTools: false });
  assert.equal(
    quick.messages[0].content.split('\n\n## Memory')[0].trim(),
    compactWithoutMemory
  );

  const complex = await captureCall(
    'Compare Redis vs Postgres for a multi-region session store with strict failover requirements'
  );
  assert.equal(complex.thinking, true);
  assert.deepEqual(complex.sampling, { temperature: 0.35, top_p: 0.92, repeat_penalty: 1.08 });
  assert.doesNotMatch(complex.messages[0].content, /Answer format:/, 'blueprint belongs in user turn, not system prompt');
  assert.match(complex.messages.at(-1).content, /\[Added by LocalGravity\]/);
  assert.match(complex.messages.at(-1).content, /Markdown table/);

  const forcedOff = await captureCall(
    'Compare Redis vs Postgres for a multi-region session store with strict failover requirements',
    { thinkingMode: 'off' }
  );
  assert.equal(forcedOff.thinking, false);
});

test('providers forward sampling options (Ollama) and thinking controls (Anthropic & OpenAI o-series)', async () => {
  const origFetch = globalThis.fetch;
  const bodies = {};
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    bodies[u] = JSON.parse(init.body);
    if (u.endsWith('/api/chat')) {
      return makeStreamResponse([JSON.stringify({ message: { content: 'ok' }, done: true }) + '\n']);
    }
    if (u.endsWith('/v1/messages')) {
      return makeStreamResponse(['event: message_stop\ndata: {}\n\n']);
    }
    if (u.endsWith('/v1/chat/completions')) {
      return makeStreamResponse(['data: [DONE]\n\n']);
    }
    return new Response('not found', { status: 404 });
  };

  try {
    await streamOllamaChat({
      baseUrl: 'http://mock-ollama.local',
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: true,
      sampling: { temperature: 0.35, top_p: 0.92, repeat_penalty: 1.08 },
    });
    assert.equal(bodies['http://mock-ollama.local/api/chat'].think, true);
    assert.equal(bodies['http://mock-ollama.local/api/chat'].options.temperature, 0.35);
    assert.equal(bodies['http://mock-ollama.local/api/chat'].options.top_p, 0.92);
    assert.equal(bodies['http://mock-ollama.local/api/chat'].options.repeat_penalty, 1.08);

    await streamAnthropicChat({
      baseUrl: 'http://mock-anthropic.local',
      apiKey: 'sk-test',
      model: 'claude-sonnet-5-6',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: true,
    });
    assert.deepEqual(bodies['http://mock-anthropic.local/v1/messages'].thinking, {
      type: 'enabled',
      budget_tokens: 8192,
    });

    await streamOpenAIChat({
      baseUrl: 'http://mock-openai.local/v1',
      apiKey: 'sk-test',
      model: 'o3-mini',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: true,
    });
    assert.equal(bodies['http://mock-openai.local/v1/chat/completions'].reasoning_effort, 'high');

    await streamOpenAIChat({
      baseUrl: 'http://mock-openai-gpt.local/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: true,
    });
    assert.equal(bodies['http://mock-openai-gpt.local/v1/chat/completions'].reasoning_effort, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('POST /api/models/config validates thinkingMode/answerStyle and syncs legacy thinking flag', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-qi-srv-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'qi-server-token';
  const srv = createAgentServer({
    authToken,
    paths,
    agendaNotifications: false,
    runAgentTurnFn: async () => {},
  });
  try {
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    const post = (body) =>
      fetch(`${base}/api/models/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': authToken },
        body: JSON.stringify(body),
      });

    assert.equal((await post({ thinkingMode: 'invalid' })).status, 400);
    assert.equal((await post({ answerStyle: 'verbose' })).status, 400);

    const saved = await (await post({ thinkingMode: 'auto', answerStyle: 'detailed' })).json();
    assert.equal(saved.config.thinkingMode, 'auto');
    assert.equal(saved.config.answerStyle, 'detailed');

    const syncedOn = await (await post({ thinking: true })).json();
    assert.equal(syncedOn.config.thinking, true);
    assert.equal(syncedOn.config.thinkingMode, 'on');

    const syncedOff = await (await post({ thinking: false })).json();
    assert.equal(syncedOff.config.thinking, false);
    assert.equal(syncedOff.config.thinkingMode, 'off');
  } finally {
    await srv.stop().catch(() => {});
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
