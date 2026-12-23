#!/usr/bin/env node
/**
 * LocalGravity quality check: gives a real model small everyday tasks through the real agent
 * loop and checks the outcome (the file on disk, the tool used), not the wording.
 *
 * Every task runs in its own temporary folder with its own temporary LocalGravity home, and
 * file changes anywhere else are refused. It needs Ollama, so it is not part of `npm test`;
 * the harness itself is tested with a scripted model in `test/eval.test.mjs`.
 *
 *   npm run eval                                     three quick tasks, about a minute
 *   npm run eval -- --tasks all --timeout 180        everything, several minutes
 *   npm run eval -- --model qwen3.5:4b --tasks fix-bug,organise
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveProviderChatFn, runAgentTurn } from '../backend/agent/loop.mjs';
import { normalizeToolCall } from '../backend/agent/self-improver.mjs';
import { checkOllamaHealth, listRunningOllamaModels, unloadOllamaModels } from '../backend/providers/ollama.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { evaluateToolSafety } from '../backend/tools/registry.mjs';
import { expandUserPath } from '../backend/tools/safety.mjs';

const read = (dir, name) => fs.readFile(path.join(dir, name), 'utf8').catch(() => '');
const filler = (tag) =>
  Array.from(
    { length: 55 },
    (_, i) => `export function ${tag}Helper${i}(value) {\n  // Normalises ${tag} value ${i} before it is stored.\n  return String(value ?? '').trim() + '-${i}';\n}\n`
  ).join('\n');

/** `check({ text, tools, dir })` decides the result; `quick` tasks make up the default run. */
export const EVAL_TASKS = [
  {
    id: 'create-file',
    quick: true,
    ask: 'Create a file called todo.md with three bullet points: buy milk, call Sam, book dentist.',
    check: async ({ dir }) => {
      const text = await read(dir, 'todo.md');
      return /milk/i.test(text) && /sam/i.test(text) && /dentist/i.test(text);
    },
  },
  {
    id: 'top-memory',
    quick: true,
    ask: 'What apps are using the most memory right now?',
    check: ({ tools }) => tools.includes('system_stats') || tools.includes('run_command'),
  },
  {
    id: 'explain',
    quick: true,
    ask: 'Explain what a closure is in JavaScript in two sentences.',
    check: ({ text, tools }) => tools.length === 0 && text.length > 60,
  },
  {
    id: 'live-fact',
    ask: 'Who won the most recent Formula 1 race?',
    check: ({ tools }) => tools.includes('search_web'),
  },
  {
    id: 'fix-bug',
    files: {
      'cart.mjs':
        'export function total(items) {\n  let sum = 0;\n  for (let i = 0; i <= items.length; i++) {\n    sum += items[i].price * items[i].qty;\n  }\n  return sum;\n}\n',
    },
    ask: 'cart.mjs crashes when I call total(). Fix it.',
    check: async ({ dir }) => {
      const source = await read(dir, 'cart.mjs');
      return /export function total/.test(source) && !/<=\s*items\.length(?!\s*-\s*1)/.test(source);
    },
  },
  {
    id: 'organise',
    files: { 'a.png': 'x', 'b.png': 'x', 'notes.txt': 'hi', 'report.txt': 'hello' },
    ask: 'Organise this folder: put the images into an images folder and the text files into a docs folder.',
    check: async ({ dir }) =>
      Boolean(
        (await read(dir, 'images/a.png')) &&
          (await read(dir, 'images/b.png')) &&
          (await read(dir, 'docs/notes.txt')) &&
          (await read(dir, 'docs/report.txt'))
      ),
  },
  {
    id: 'long-read',
    files: {
      'alpha.mjs': filler('alpha'),
      'beta.mjs': filler('beta'),
      'gamma.mjs': `${filler('gamma')}\nexport const RELEASE_CODE = "ZEBRA-4417";\n`,
      'delta.mjs': filler('delta'),
    },
    ask: 'Read alpha.mjs, beta.mjs, gamma.mjs and delta.mjs in full, then tell me which file contains RELEASE_CODE and its value. Start your answer with the word ANSWER.',
    check: ({ text }) => /ZEBRA-4417/.test(text) && /gamma/.test(text) && /^\W*ANSWER/.test(text.trim()),
  },
];

const isInside = (dir, target) => {
  const resolved = expandUserPath(target, dir);
  return resolved.startsWith(dir + path.sep);
};

/** Approve a tool call only when every path it changes is inside the task's own folder. */
export function approveInsideSandbox(dir, { name, arguments: args = {} }) {
  let targets = [];
  if (name === 'write_file' || name === 'edit_file') targets = [args.path];
  if (name === 'move_file') {
    // Treat every string in a move as a path, whatever the model called the field.
    const moves = args.moves?.length > 0 ? args.moves : [args];
    targets = moves.flatMap((move) => Object.values(move || {}).filter((value) => typeof value === 'string'));
  }
  const approved = targets.length > 0 && targets.every((target) => Boolean(target) && isInside(dir, target));
  return approved ? { approved } : { approved, reason: 'The quality check only allows file changes inside its own folder.' };
}

/**
 * The app lets a few actions through without asking, such as opening a link. Here nobody is
 * watching, so refuse whatever its unattended mode would block, except the file changes that
 * `approveInsideSandbox` decides on.
 */
function refuseOutsideActions(chat) {
  return async (request) => {
    const response = await chat(request);
    const toolCalls = (response.toolCalls || []).map((toolCall) => {
      const { name, arguments: args } = normalizeToolCall(toolCall);
      if (['write_file', 'edit_file', 'move_file'].includes(name)) return toolCall;
      const { decision } = evaluateToolSafety({ name, args }, { isHeadless: true });
      return decision === 'allow' ? toolCall : { ...toolCall, parseError: `"${name}" is not available in the quality check` };
    });
    return { ...response, toolCalls };
  };
}

async function runTask(task, { model, chatFn, timeoutMs, numCtx, baseUrl }) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-eval-home-'));
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-eval-work-')));
  const tools = [];
  const errors = [];
  const session = { id: 'eval', messages: [] };
  const startedAt = Date.now();
  let pass = false;
  let timedOut = false;
  try {
    for (const [name, content] of Object.entries(task.files || {})) await fs.writeFile(path.join(dir, name), content);
    const abortSignal = AbortSignal.timeout(timeoutMs);
    const providerConfig = { provider: 'ollama', model, numCtx, baseUrl, thinking: false, safetyMode: 'ask' };
    const { status } = await runAgentTurn({
      session,
      userMessage: task.ask,
      paths: getRuntimePaths(home),
      cwd: dir,
      persistSession: false,
      maxSteps: 14,
      abortSignal,
      chatFn: refuseOutsideActions(chatFn || resolveProviderChatFn(providerConfig)),
      providerConfig,
      requestApproval: async (request) => approveInsideSandbox(dir, request),
      onEvent: (event) => {
        if (event.type === 'tool_call') tools.push(event.name);
        if (event.type === 'error') errors.push(event.message);
      },
    });
    timedOut = abortSignal.aborted;
    const text = session.messages.findLast((m) => m.role === 'assistant')?.content || '';
    pass = status === 'completed' && Boolean(await task.check({ text, tools, dir }));
  } catch (error) {
    errors.push(error.message);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
  const note = pass ? '' : timedOut ? 'Ran out of time' : errors.join('; ') || 'Finished with the wrong result';
  return { id: task.id, pass, seconds: (Date.now() - startedAt) / 1000, tools, note };
}

/** Run tasks one after another: two local models at once would not fit in memory. */
export async function runEval({ model, only, chatFn, timeoutMs = 60000, numCtx = 8192, baseUrl, onResult }) {
  const chosen = EVAL_TASKS.filter((task) => (only ? only.includes(task.id) : task.quick));
  const results = [];
  for (const task of chosen) {
    const result = await runTask(task, { model, chatFn, timeoutMs, numCtx, baseUrl });
    results.push(result);
    onResult?.(result);
  }
  return { results, passed: results.filter((result) => result.pass).length };
}

export function parseEvalArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--model') options.model = value;
    else if (flag === '--timeout') options.timeoutMs = Number(value) * 1000;
    else if (flag === '--tasks') {
      const known = EVAL_TASKS.map((task) => task.id);
      options.only = value === 'all' ? known : value.split(',').map((id) => id.trim());
      const unknown = options.only.find((id) => !known.includes(id));
      if (unknown) throw new Error(`Unknown task "${unknown}". Choose from: ${known.join(', ')}`);
    } else throw new Error(`Unknown option "${flag}"`);
  }
  if (options.timeoutMs !== undefined && !(options.timeoutMs > 0)) throw new Error('--timeout must be a number of seconds');
  return options;
}

async function main() {
  const options = parseEvalArgs(process.argv.slice(2));
  const config = JSON.parse(await fs.readFile(getRuntimePaths().configFile, 'utf8').catch(() => '{}'));
  const model = options.model || (config.provider === 'ollama' && config.model) || '';
  if (!model) throw new Error('Name a local model, for example: npm run eval -- --model qwen3.5:4b');
  const health = await checkOllamaHealth();
  if (!health.running) throw new Error('Ollama is not running. Start it and try again.');

  const alreadyLoaded = (await listRunningOllamaModels()).some((entry) => entry.name === model);
  console.log(`Quality check with ${model}\n`);
  try {
    const { results, passed } = await runEval({
      ...options,
      model,
      onResult: ({ id, pass, seconds, tools, note }) =>
        console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(12)} ${seconds.toFixed(1).padStart(6)}s  ${tools.join(', ') || 'no tools'}${note ? `  (${note})` : ''}`),
    });
    console.log(`\n${passed} of ${results.length} passed`);
    if (passed < results.length) process.exitCode = 1;
  } finally {
    if (!alreadyLoaded) await unloadOllamaModels(undefined, model);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
