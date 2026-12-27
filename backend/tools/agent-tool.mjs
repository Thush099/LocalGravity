import { runAgentTurn } from '../agent/loop.mjs';
import { loadSession, saveSession } from '../state/storage.mjs';
import crypto from 'node:crypto';

/**
 * Build one verifier's prompt: independently check the proposed answer against the task
 * and end with a machine-readable verdict line. Read-only by instruction — a verifier
 * inspects and reasons, it never edits files.
 */
export function buildVerifierPrompt(task, answer) {
  return [
    'You are one independent verifier in a multi-agent review. Check the proposed answer below against the task.',
    'Do not modify any files or run destructive commands — verify by inspection and reasoning only.',
    'Do not assume the answer is correct; look for concrete mistakes.',
    `Task: ${task}`,
    `Proposed answer: ${answer}`,
    'End your reply with exactly one final line: "VERDICT: CONFIRMED", "VERDICT: REFUTED", or "VERDICT: UNCERTAIN".',
  ].join('\n');
}

/**
 * The verdict from one verifier's reply (confirmed / refuted / uncertain). The last
 * "VERDICT: …" line wins so a verifier that reconsiders mid-reply ends on its final call;
 * a reply without a verdict counts as uncertain rather than guessed.
 */
export function parseVerifierVerdict(text) {
  const matches = [...String(text || '').matchAll(/VERDICT:\s*(CONFIRMED|REFUTED|UNCERTAIN)/gi)];
  if (matches.length === 0) return 'uncertain';
  return matches[matches.length - 1][1].toLowerCase();
}

/**
 * Aggregate independent verifier verdicts into one honest overall call. The answer is
 * only "confirmed" on a unanimous confirmation and only "refuted" on a unanimous
 * refutation; verifiers that contradict each other are "disputed", and anything short
 * of agreement stays "uncertain". The counts travel along so the surface never hides a
 * split behind a single word.
 */
export function summarizeVerifications(results = []) {
  const counts = { confirmed: 0, refuted: 0, uncertain: 0 };
  for (const result of results) {
    counts[result.verdict] = (counts[result.verdict] || 0) + 1;
  }
  let overall = 'uncertain';
  if (results.length > 0 && counts.confirmed === results.length) overall = 'confirmed';
  else if (results.length > 0 && counts.refuted === results.length) overall = 'refuted';
  else if (counts.confirmed > 0 && counts.refuted > 0) overall = 'disputed';
  return { overall, counts, total: results.length };
}

/** Cap on the verdict history kept per session — enough to see how a claim evolved, small
 * enough to never bloat the session file it persists with. */
export const VERIFY_HISTORY_LIMIT = 20;

/**
 * The matching key for repeat checks: a task compared on its words alone (indentation and
 * line-wrap differences ignored) so re-asking the same question finds its earlier verdicts.
 * Pure and unit-tested.
 */
export function normalizeTaskKey(task) {
  return String(task || '').trim().replace(/\s+/g, ' ');
}

/**
 * Append one run's verdict to a session's verification history, keeping only the most
 * recent `limit` entries so a long session stays lean. Pure and unit-tested — the history
 * rides on the session object and persists with it; this never touches storage itself.
 */
export function recordVerdictHistory(history, entry, limit = VERIFY_HISTORY_LIMIT) {
  const entries = Array.isArray(history) ? history : [];
  return [...entries, entry].slice(-Math.max(1, limit));
}

/**
 * The earlier verdicts for the same task within one session's history — everything checked
 * before this run, matched on the task's words. Pure and unit-tested.
 */
export function priorVerdictsFor(history, task) {
  const key = normalizeTaskKey(task);
  return (Array.isArray(history) ? history : []).filter((entry) => normalizeTaskKey(entry?.task) === key);
}

/**
 * The prior-verdict lines for a verification report: one dated line per earlier run with
 * its verdict, tally, and answer excerpt, so a repeat check shows how the call has moved
 * instead of starting from a blank slate. Pure and unit-tested.
 */
export function formatPriorVerdicts(priors = []) {
  return priors.map((prior) => {
    const tally = prior.counts
      ? ` (${prior.counts.confirmed} confirmed, ${prior.counts.refuted} refuted, ${prior.counts.uncertain} uncertain)`
      : '';
    const excerpt = prior.answerExcerpt ? ` — answer: "${prior.answerExcerpt}"` : '';
    return `- ${prior.at || 'earlier'}: ${String(prior.overall || 'uncertain').toUpperCase()}${tally}${excerpt}`;
  });
}

/**
 * How a repeat check's verdict is moving versus the earliest prior verdict in the session:
 * "improving" (rank rose), "regressing" (rank fell), or "stable" (same rank). Verdicts rank
 * refuted < uncertain < confirmed; a disputed verdict (verifiers split) counts as the middle
 * rank. Null when there is no earlier verdict to compare against. Pure and unit-tested.
 */
export function verdictTrend(priors = [], currentOverall) {
  const ranks = { refuted: 0, uncertain: 1, disputed: 1, confirmed: 2 };
  const earliest = Array.isArray(priors) ? priors[0] : undefined;
  if (!earliest) return null;
  const before = ranks[earliest.overall] ?? 1;
  const now = ranks[currentOverall] ?? 1;
  if (now > before) return 'improving';
  if (now < before) return 'regressing';
  return 'stable';
}

/**
 * The human-readable report for one verification run: the per-verifier lines, the overall
 * verdict with its honest tally, and — when this task was verified before in the same
 * session — the earlier verdicts, headed by the trend versus the earliest one. Pure and
 * unit-tested.
 */
export function buildVerificationReport({ results = [], summary, elapsedMs = 0, priors = [] }) {
  const lines = results.map((result, i) => {
    const note = result.error ? ` (error: ${result.error})` : '';
    const reasoning = String(result.text || '').replace(/\s+/g, ' ').slice(0, 200).trim();
    return `- Verifier ${i + 1}: ${result.verdict.toUpperCase()}${note}${reasoning ? ` — ${reasoning}` : ''}`;
  });
  const tally = `(${summary.counts.confirmed} confirmed, ${summary.counts.refuted} refuted, ${summary.counts.uncertain} uncertain)`;
  const report = [
    `Parallel verification complete — ${summary.total} verifiers, ${(elapsedMs / 1000).toFixed(1)}s.`,
    '',
    ...lines,
    '',
    `Overall verdict: ${summary.overall.toUpperCase()} ${tally}`,
  ];
  if (priors.length > 0) {
    const trend = verdictTrend(priors, summary.overall);
    const trendLabel = trend ? ` — ${trend}` : '';
    report.push('', `Prior verdicts for this task in this session (${priors.length})${trendLabel}:`, ...formatPriorVerdicts(priors));
  }
  return report.join('\n');
}

/**
 * Run `count` verifiers over the same task and answer in parallel, each with its own
 * fresh sub-session, then aggregate their verdicts. `runTurn` is injectable so the
 * parallelism and aggregation are testable without a live model; a verifier that errors
 * out counts as uncertain instead of dragging the whole review down.
 */
export async function runVerifiers({ task, answer, count = 2, runTurn }) {
  const clamped = Math.min(Math.max(Number(count) || 2, 2), 3);
  const started = Date.now();
  const results = await Promise.all(
    Array.from({ length: clamped }, async (_unused, index) => {
      try {
        const text = await runTurn({ task, answer, index });
        return { index, verdict: parseVerifierVerdict(text), text: String(text || '') };
      } catch (err) {
        return { index, verdict: 'uncertain', text: '', error: err.message };
      }
    })
  );
  return { results, summary: summarizeVerifications(results), elapsedMs: Date.now() - started };
}

/**
 * Tool for delegating a sub-task to a fresh agent instance.
 * This enables multi-agent collaboration by allowing the primary agent to
 * offload specific problems (e.g. "research this API", "write tests for this module")
 * to a sub-agent with its own context.
 */
export async function delegateTaskTool(args, context) {
  const { task, mode = 'auto', provider, model, cwd } = args;
  const { paths, sessionId } = context;

  if (!task) {
    return { ok: false, error: 'task description is required' };
  }

  try {
    // Create a transient sub-session ID
    const subSessionId = `sub-${crypto.randomBytes(4).toString('hex')}`;
    
    // We don't want to pollute the main session, but we might want to inherit some state
    const subSession = {
      id: subSessionId,
      title: `Sub-task: ${task.slice(0, 40)}...`,
      source: 'delegated',
      provider: provider || context.providerConfig?.provider,
      model: model || context.providerConfig?.model,
      cwd: cwd || context.cwd || '',
      mode: mode,
      messages: [],
      parentSessionId: sessionId
    };

    let resultText = '';
    const onEvent = (event) => {
      if (event.type === 'text_delta') {
        resultText += event.text;
      }
      // We could also stream this back to the user if we wanted to show progress
    };

    // Run the sub-agent turn
    const { status } = await runAgentTurn({
      session: subSession,
      userMessage: task,
      attachments: [],
      paths,
      providerConfig: {
        ...context.providerConfig,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      },
      mode,
      cwd: subSession.cwd,
      onEvent,
      abortSignal: context.abortSignal,
      requestApproval: context.requestApproval, // Sub-agent still respects user approval
      isHeadless: context.isHeadless,
      allowAutoRun: context.allowAutoRun,
    });
    if (status === 'error') {
      return { ok: false, error: `Delegation failed: ${subSession.messages.at(-1)?.content}` };
    }

    return { 
      ok: true, 
      output: `Sub-agent completed task: "${task}"\n\nResult:\n${resultText}`,
      subSessionId 
    };
  } catch (err) {
    return { ok: false, error: `Delegation failed: ${err.message}` };
  }
}

/**
 * Tool for multi-agent parallel verification. The same question goes to 2–3 fresh
 * sub-agents at once (plan #6's verification half — `delegate_task` covers delegation),
 * and their independent verdicts are cross-checked into one overall call instead of
 * trusting a single model answer. Each run's verdict is recorded on the session, so a
 * repeat check of the same task also reports the earlier verdicts. `deps.runVerifiers` is
 * injectable so the history behaviour is testable without a live model.
 */
export async function verifyTaskTool(args, context, deps = {}) {
  const { task, answer, verifiers = 2, provider, model, cwd } = args;
  const { paths } = context;
  const runVerifierSuite = deps.runVerifiers || runVerifiers;

  if (!task) {
    return { ok: false, error: 'task is required' };
  }
  if (!answer) {
    return { ok: false, error: 'answer is required (the claim to verify)' };
  }

  const runTurn = async ({ task: subTask, answer: subAnswer, index }) => {
    const subSession = {
      id: `verify-${crypto.randomBytes(4).toString('hex')}`,
      title: `Verification #${index + 1}: ${subTask.slice(0, 40)}...`,
      source: 'delegated',
      provider: provider || context.providerConfig?.provider,
      model: model || context.providerConfig?.model,
      cwd: cwd || context.cwd || '',
      mode: 'auto',
      messages: [],
      parentSessionId: context.sessionId,
    };
    let resultText = '';
    await runAgentTurn({
      session: subSession,
      userMessage: buildVerifierPrompt(subTask, subAnswer),
      attachments: [],
      paths,
      providerConfig: {
        ...context.providerConfig,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      },
      mode: 'auto',
      cwd: subSession.cwd,
      onEvent: (event) => {
        if (event.type === 'text_delta') resultText += event.text;
      },
      abortSignal: context.abortSignal,
      requestApproval: context.requestApproval, // Verifiers still respect user approval.
      isHeadless: context.isHeadless,
      allowAutoRun: context.allowAutoRun,
    });
    return resultText;
  };

  try {
    const history = Array.isArray(context.session?.verifyTaskHistory) ? context.session.verifyTaskHistory : [];
    const priors = priorVerdictsFor(history, task);
    const { results, summary, elapsedMs } = await runVerifierSuite({
      task,
      answer,
      count: verifiers,
      runTurn,
    });
    if (context.session) {
      context.session.verifyTaskHistory = recordVerdictHistory(history, {
        task,
        answerExcerpt: String(answer).replace(/\s+/g, ' ').slice(0, 120).trim(),
        overall: summary.overall,
        counts: summary.counts,
        at: new Date().toISOString(),
      });
    }
    return {
      ok: true,
      output: buildVerificationReport({ results, summary, elapsedMs, priors }),
      summary,
      priorVerdicts: priors,
    };
  } catch (err) {
    return { ok: false, error: `Verification failed: ${err.message}` };
  }
}

/**
 * Run up to 4 independent sub-tasks with a bounded concurrency pool so local Macs
 * do not thrash memory while cloud providers can fan out across all 4 tasks at once.
 * Preserves input order and isolates individual failures.
 */
export async function runSwarmTasks({ tasks = [], maxConcurrency = 2, runSubTask }) {
  if (!Array.isArray(tasks)) {
    throw new Error('tasks must be an array of 1-4 independent sub-tasks.');
  }
  const normalized = [];
  for (const raw of tasks) {
    if (typeof raw === 'string') {
      const taskText = raw.trim();
      if (!taskText) continue;
      normalized.push({ task: taskText, role: `Agent ${normalized.length + 1}`, mode: 'auto' });
    } else if (raw && typeof raw === 'object') {
      const taskText = String(raw.task || '').trim();
      if (!taskText) continue;
      const role = String(raw.role || '').trim() || `Agent ${normalized.length + 1}`;
      const mode = String(raw.mode || 'auto').trim() || 'auto';
      normalized.push({
        task: taskText,
        role,
        mode,
        ...(raw.provider ? { provider: raw.provider } : {}),
        ...(raw.model ? { model: raw.model } : {}),
        ...(raw.cwd ? { cwd: raw.cwd } : {}),
      });
    }
  }
  if (normalized.length === 0) {
    throw new Error('At least one valid sub-task is required.');
  }

  const bounded = normalized.slice(0, 4);
  const limit = Math.max(1, Math.min(4, Math.floor(Number(maxConcurrency) || 2), bounded.length));
  const results = new Array(bounded.length);
  let nextIdx = 0;
  const started = Date.now();

  const worker = async () => {
    while (nextIdx < bounded.length) {
      const index = nextIdx++;
      const item = bounded[index];
      try {
        const out = await runSubTask({ ...item, index });
        if (out && typeof out === 'object' && 'ok' in out) {
          results[index] = {
            index,
            role: item.role,
            task: item.task,
            mode: item.mode,
            ok: Boolean(out.ok),
            text: String(out.text ?? out.output ?? ''),
            ...(out.error ? { error: String(out.error) } : {}),
          };
        } else {
          results[index] = {
            index,
            role: item.role,
            task: item.task,
            mode: item.mode,
            ok: true,
            text: String(out ?? ''),
          };
        }
      } catch (err) {
        results[index] = {
          index,
          role: item.role,
          task: item.task,
          mode: item.mode,
          ok: false,
          text: '',
          error: err?.message || String(err),
        };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));
  return { results, elapsedMs: Date.now() - started };
}

/**
 * Tool for fanning out 2-4 independent sub-tasks across fresh sub-agents in parallel
 * with RAM-safe concurrency (2 on local Ollama, 4 on cloud providers).
 */
export async function swarmTasksTool(args = {}, context = {}, deps = {}) {
  const { tasks, provider, model, cwd } = args;
  const runSuite = deps.runSwarmTasks || runSwarmTasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, error: 'tasks array is required (1-4 independent sub-tasks).' };
  }

  const effectiveProvider = provider || context.providerConfig?.provider || 'ollama';
  const maxConcurrency = effectiveProvider === 'ollama' ? 2 : 4;

  const defaultRunSubTask = async ({ task, role, mode, provider: taskProvider, model: taskModel, cwd: taskCwd }) => {
    const subProvider = taskProvider || provider || context.providerConfig?.provider;
    const subModel = taskModel || model || context.providerConfig?.model;
    const subCwd = taskCwd || cwd || context.cwd || '';
    const subSession = {
      id: `swarm-${crypto.randomBytes(4).toString('hex')}`,
      title: `Swarm (${role}): ${task.slice(0, 40)}`,
      source: 'delegated',
      provider: subProvider,
      model: subModel,
      cwd: subCwd,
      mode: mode || 'auto',
      messages: [],
      parentSessionId: context.sessionId,
    };
    let resultText = '';
    const { status } = await runAgentTurn({
      session: subSession,
      userMessage: task,
      attachments: [],
      paths: context.paths,
      providerConfig: {
        ...context.providerConfig,
        ...(subProvider ? { provider: subProvider } : {}),
        ...(subModel ? { model: subModel } : {}),
      },
      mode: mode || 'auto',
      cwd: subCwd,
      onEvent: (event) => {
        if (event.type === 'text_delta') resultText += event.text;
      },
      abortSignal: context.abortSignal,
      requestApproval: context.requestApproval,
      isHeadless: context.isHeadless,
      allowAutoRun: context.allowAutoRun,
    });
    if (status === 'error') {
      return { ok: false, error: subSession.messages.at(-1)?.content || 'Sub-task failed.' };
    }
    if (status === 'cancelled') {
      return { ok: false, error: 'Sub-task cancelled.' };
    }
    return { ok: true, text: resultText.trim() || subSession.messages.at(-1)?.content || '' };
  };

  try {
    const { results, elapsedMs } = await runSuite({
      tasks,
      maxConcurrency,
      runSubTask: deps.runSubTask || defaultRunSubTask,
    });
    const okCount = results.filter((r) => r.ok).length;
    const sections = results.map((r, i) => {
      const heading = `### Agent ${i + 1} (${r.role})`;
      if (!r.ok) {
        return `${heading}\nFailed: ${r.error || r.text || 'Sub-task error'}`;
      }
      return `${heading}\n${String(r.text || '').trim() || '(no output)'}`;
    });
    const output = `Parallel swarm complete — ${okCount}/${results.length} succeeded, ${(elapsedMs / 1000).toFixed(1)}s.\n\n${sections.join('\n\n')}`;
    if (okCount === 0) {
      return { ok: false, error: `All ${results.length} swarm sub-tasks failed.`, output, results, elapsedMs };
    }
    return { ok: true, output, results, elapsedMs };
  } catch (err) {
    return { ok: false, error: `Swarm failed: ${err.message}` };
  }
}
