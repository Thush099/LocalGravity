import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runAgentTurn } from './agent/loop.mjs';
import { recordAutomationFailure, runOutcome, updateAutomationRecord } from './automations.mjs';
import { ensureOllamaRunning } from './providers/ollama.mjs';
import { getRuntimePaths } from './state/paths.mjs';
import { loadAutomations, loadConfig, saveSession } from './state/storage.mjs';
import { escapeAppleScriptString } from './tools/macos-tool.mjs';

const execFileAsync = promisify(execFile);

/** Model text goes into a string literal: shorten it first, so an escape is never cut in half. */
export function buildNotificationScript(title, message) {
  const safeTitle = escapeAppleScriptString(String(title).slice(0, 80));
  const safeMsg = escapeAppleScriptString(String(message).replace(/\s+/g, ' ').slice(0, 180));
  return `display notification "${safeMsg}" with title "${safeTitle}"`;
}

async function notifyMac(title, message) {
  try {
    await execFileAsync('osascript', ['-e', buildNotificationScript(title, message)]);
  } catch {
    // Notifications are best-effort
  }
}

async function main() {
  const idx = process.argv.indexOf('--automation');
  const automationId = idx !== -1 ? process.argv[idx + 1] : null;
  if (!automationId) {
    console.error('Usage: node cli-run.mjs --automation <id>');
    process.exit(1);
  }

  const paths = getRuntimePaths();
  const automations = await loadAutomations(paths);
  const automation = automations.find((a) => a.id === automationId);
  if (!automation) {
    console.error(`Automation "${automationId}" not found.`);
    process.exit(1);
  }

  const config = await loadConfig(paths);
  let ollamaHandle = { startedByUs: false, stop: async () => {} };

  try {
    if ((config.provider || 'ollama') === 'ollama') {
      ollamaHandle = await ensureOllamaRunning();
    }

    const session = {
      id: `sched-${automation.id}-${Date.now()}`,
      title: `Scheduled: ${automation.name}`,
      source: 'scheduled',
      provider: config.provider || 'ollama',
      model: config.model || 'qwen3.5:4b',
      updatedAt: new Date().toISOString(),
      messages: [],
    };

    const result = await runAgentTurn({
      session,
      userMessage: automation.prompt,
      attachments: Array.isArray(automation.attachments) ? automation.attachments : [],
      paths,
      providerConfig: config,
      isHeadless: true,
      allowAutoRun: Boolean(automation.allowAutoRun),
      persistSession: true,
    });

    await saveSession(session, paths);
    // The agent loop reports an internal failure as a status, not by throwing, so the
    // outcome decides whether the reason is kept — only a completed run clears it.
    const outcome = runOutcome(result);
    await updateAutomationRecord(
      automation.id,
      (cur) => ({
        ...cur,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: outcome.status,
        lastRunError: outcome.error,
        lastSessionId: session.id,
      }),
      paths
    );

    const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
    await notifyMac(
      `LocalGravity: ${automation.name}`,
      outcome.status === 'completed'
        ? lastAssistant?.content || 'Scheduled task completed.'
        : outcome.error || `Status: ${outcome.status}`
    );
  } catch (err) {
    // The run never reached its own completion record; mark the attempt as failed so the
    // automation card does not keep showing the previous success as if nothing happened.
    await recordAutomationFailure(automation.id, paths, err.message).catch(() => {});
    await notifyMac(`LocalGravity Error: ${automation.name}`, err.message);
    process.exitCode = 1;
  } finally {
    if (ollamaHandle.startedByUs) {
      await ollamaHandle.stop();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
