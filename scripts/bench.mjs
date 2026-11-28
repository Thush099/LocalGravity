#!/usr/bin/env node
/**
 * LocalGravity benchmark suite — token efficiency and pipeline latency for the agent
 * stack, measured entirely on-device with deterministic synthetic data (no network, no
 * model). Model inference latency is tracked live in the app (model-speed telemetry);
 * this suite covers the deterministic costs around it:
 *
 *   - token efficiency: full vs compact tool schemas, and context-compaction savings
 *   - pipeline latency: tool selection and compaction on realistic workloads
 *
 * Every measurement helper is pure and unit-tested in `test/stress.test.mjs`.
 * Run the report with `npm run bench`.
 */
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  compactConversation,
  estimateToolsTokens,
} from '../backend/agent/compactor.mjs';
import { compactToolDefinitions, selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

/** Deterministic pseudo-random source (LCG) so every bench run measures the same workload. */
function makeRng(seed = 20261128) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * Build a synthetic long-running session (alternating user/assistant turns, some with
 * tool calls) sized like a heavy multi-hour session. Deterministic for stable numbers.
 */
export function buildSyntheticSession(turnCount = 200) {
  const rng = makeRng();
  const messages = [{ role: 'system', content: 'You are LocalGravity, a macOS command center.' }];
  for (let i = 0; i < turnCount; i += 1) {
    const userLen = 80 + Math.floor(rng() * 320);
    const assistantLen = 120 + Math.floor(rng() * 780);
    messages.push({ role: 'user', content: `Task ${i}: ${'context '.repeat(Math.ceil(userLen / 8))}`.slice(0, userLen) });
    const assistant = {
      role: 'assistant',
      content: `Step ${i}: ${'analysis '.repeat(Math.ceil(assistantLen / 10))}`.slice(0, assistantLen),
    };
    if (i % 5 === 0) {
      assistant.toolCalls = Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, j) => ({
        id: `call-${i}-${j}`,
        name: 'run_command',
        arguments: { command: `echo step-${i}-${j}` },
      }));
    }
    messages.push(assistant);
  }
  return messages;
}

/**
 * A corpus of realistic prompts covering the tool-selector's domain groups, task
 * fallbacks, and pure-text transforms — the kinds of turns a real day produces.
 */
export function buildPromptCorpus() {
  return [
    'Search the web for Swift concurrency best practices',
    'Look up the latest news about local LLMs',
    'Fetch https://example.com and summarize it',
    'Calculate 15% of 240 plus the shipping fee',
    'What is 37*19+5?',
    'Open Safari and go to my bookmarks',
    'Launch the Notes app and find my meeting note',
    'What time is it in Tokyo?',
    'What is today\'s date?',
    'Read the file package.json and explain the scripts',
    'List the files in this folder and tell me what the project does',
    'Run npm test and report any failures',
    'Create a git commit for the current changes',
    'Show me the git diff for this repository',
    'Remember my preference for dark mode',
    'Search my knowledge base for the brand guide',
    'Teach a skill that converts MOV files to MP4',
    'Check the SQLite database at ./data/app.db for recent rows',
    'Show running Docker containers and their stats',
    'Set the volume to 30 percent',
    'Take a screenshot of my main display',
    'Find PDFs in my Downloads folder from this week',
    'Summarize my clipboard text into three bullets',
    'Add a deep-focus block to my timetable for tomorrow at 9am',
    'Rewrite this paragraph to be more concise: The quick brown fox jumped over the lazy dog near the riverbank while the sun was setting behind the hills.',
    'Humanize the following text so it reads naturally: Our synergistic solutions empower stakeholders to unlock value across the board.',
    'Turn these notes into a polite email: notes follow below with several bullet points about the quarterly review meeting scheduled for Friday morning.',
  ];
}

/**
 * Token efficiency of the tool schemas handed to a local model: full catalog vs the
 * compact form used for small context budgets.
 */
export function measureToolSchemaTokens(tools = TOOL_DEFINITIONS) {
  const fullTokens = estimateToolsTokens(tools);
  const compactTokens = estimateToolsTokens(compactToolDefinitions(tools));
  const savedTokens = Math.max(0, fullTokens - compactTokens);
  return {
    tools: tools.length,
    fullTokens,
    compactTokens,
    savedTokens,
    savedPct: fullTokens > 0 ? (savedTokens / fullTokens) * 100 : 0,
  };
}

/**
 * Token savings from context compaction on a long session, plus how long the
 * compaction pass itself took.
 */
export async function measureCompactionSavings({ messages, numCtx = 16384, summarizeFn } = {}) {
  const startedAt = performance.now();
  const result = await compactConversation(messages, {
    numCtx,
    summarizeFn: summarizeFn ?? (async () => 'Benchmark summary of earlier work.'),
  });
  const elapsedMs = performance.now() - startedAt;
  const savedTokens = Math.max(0, result.tokensBefore - result.tokensAfter);
  return {
    messages: messages.length,
    compacted: result.compacted,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
    savedTokens,
    savedPct: result.tokensBefore > 0 ? (savedTokens / result.tokensBefore) * 100 : 0,
    elapsedMs,
  };
}

/**
 * Tool-selection latency over the prompt corpus, with the tool counts a local model
 * would receive. Repeats the corpus `iterations` times for stable timing numbers.
 */
export function measureSelectionLatency({
  tools = TOOL_DEFINITIONS,
  prompts = buildPromptCorpus(),
  iterations = 25,
} = {}) {
  const timings = [];
  let selectedTotal = 0;
  let selectedMax = 0;
  let runs = 0;
  for (let i = 0; i < iterations; i += 1) {
    for (const prompt of prompts) {
      const startedAt = performance.now();
      const selected = selectToolsForTurn(tools, { provider: 'ollama', userMessage: prompt });
      timings.push(performance.now() - startedAt);
      selectedTotal += selected.length;
      selectedMax = Math.max(selectedMax, selected.length);
      runs += 1;
    }
  }
  const totalMs = timings.reduce((sum, ms) => sum + ms, 0);
  return {
    prompts: prompts.length,
    iterations,
    runs,
    avgMs: runs > 0 ? totalMs / runs : 0,
    minMs: timings.length > 0 ? Math.min(...timings) : 0,
    maxMs: timings.length > 0 ? Math.max(...timings) : 0,
    avgSelectedTools: runs > 0 ? selectedTotal / runs : 0,
    maxSelectedTools: selectedMax,
  };
}

/** Run every benchmark and return the structured results. */
export async function runBenchmarks() {
  const schema = measureToolSchemaTokens();
  const compaction = await measureCompactionSavings({ messages: buildSyntheticSession(200) });
  const selection = measureSelectionLatency();
  return { schema, compaction, selection };
}

const pct = (value) => `${value.toFixed(1)}%`;
const ms = (value) => `${value.toFixed(2)}ms`;

/** Render benchmark results as a plain-text report. */
export function formatBenchReport({ schema, compaction, selection }) {
  return [
    'LocalGravity benchmark suite (deterministic, on-device)',
    '',
    'Token efficiency',
    `  tool schemas:      ${schema.tools} tools, ${schema.fullTokens} tok full → ${schema.compactTokens} tok compact (saved ${pct(schema.savedPct)})`,
    `  compaction:        ${compaction.messages} messages, ${compaction.tokensBefore} tok → ${compaction.tokensAfter} tok (saved ${pct(compaction.savedPct)}, ${ms(compaction.elapsedMs)})`,
    '',
    'Pipeline latency',
    `  tool selection:    ${selection.runs} runs over ${selection.prompts} prompts, avg ${ms(selection.avgMs)} (min ${ms(selection.minMs)}, max ${ms(selection.maxMs)})`,
    `  selected tools:    avg ${selection.avgSelectedTools.toFixed(1)}, max ${selection.maxSelectedTools} per turn`,
    '',
    'Note: model inference latency is measured live in the app (model-speed telemetry),',
    'not here — this suite benchmarks the deterministic pipeline around the model.',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await runBenchmarks();
  console.log(formatBenchReport(results));
}
