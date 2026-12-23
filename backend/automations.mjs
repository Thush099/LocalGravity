import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getRuntimePaths } from './state/paths.mjs';
import { loadAutomations, saveAutomations } from './state/storage.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function unescapeXml(str) {
  return str
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

const SAFE_AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Automation ids become launchd labels and plist/log filenames. Keep every id a
 * single path component so a crafted one cannot walk out of those directories.
 */
export function isSafeAutomationId(id) {
  return typeof id === 'string' && SAFE_AUTOMATION_ID.test(id);
}

export function getCliRunnerPath() {
  return path.resolve(__dirname, 'cli-run.mjs');
}

/**
 * The Node path to store in a launch agent. Homebrew runs Node from a folder named after its
 * version and deletes that folder on upgrade, so use the link that leads there instead.
 */
export async function stableNodePath(
  nodePath = process.execPath,
  links = ['/opt/homebrew/bin/node', '/usr/local/bin/node']
) {
  for (const link of links) {
    if ((await fs.realpath(link).catch(() => null)) === nodePath) return link;
  }
  return nodePath;
}

/**
 * Generate a macOS launchd user agent plist for an automation.
 */
export function buildLaunchAgentPlist({
  id,
  label = `com.localgravity.${id}`,
  scriptPath = getCliRunnerPath(),
  nodePath = process.execPath,
  intervalSeconds,
  calendarInterval,
  logDir = path.join(os.homedir(), '.localgravity', 'logs'),
}) {
  if (!isSafeAutomationId(id)) throw new Error('Invalid automation id.');
  const scheduleBlock = calendarInterval
    ? [
        '  <key>StartCalendarInterval</key>',
        '  <dict>',
        ...(calendarInterval.Hour !== undefined
          ? [`    <key>Hour</key>`, `    <integer>${Number(calendarInterval.Hour)}</integer>`]
          : []),
        ...(calendarInterval.Minute !== undefined
          ? [`    <key>Minute</key>`, `    <integer>${Number(calendarInterval.Minute)}</integer>`]
          : []),
        ...(calendarInterval.Weekday !== undefined
          ? [`    <key>Weekday</key>`, `    <integer>${Number(calendarInterval.Weekday)}</integer>`]
          : []),
        '  </dict>',
      ].join('\n')
    : `  <key>StartInterval</key>\n  <integer>${Math.max(300, Number(intervalSeconds) || 86400)}</integer>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(scriptPath)}</string>
    <string>--automation</string>
    <string>${escapeXml(id)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>OLLAMA_FLASH_ATTENTION</key>
    <string>1</string>
    <key>OLLAMA_KV_CACHE_TYPE</key>
    <string>q8_0</string>
  </dict>
${scheduleBlock}
  <key>StandardOutPath</key>
  <string>${escapeXml(path.join(logDir, `${id}.out.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(path.join(logDir, `${id}.err.log`))}</string>
</dict>
</plist>
`;
}

async function launchctlUnload(plistPath) {
  try {
    await execFileAsync('launchctl', ['unload', '-w', plistPath]);
  } catch {
    // Ignore if not currently loaded
  }
}

async function launchctlLoad(plistPath) {
  // `launchctl load` exits with 0 even when it fails; only its message says so.
  const { stderr } = await execFileAsync('launchctl', ['load', '-w', plistPath]);
  const failure = /^Load failed.*$/m.exec(stderr);
  if (failure) throw new Error(`macOS did not accept the schedule. ${failure[0]}`);
}

async function withAutomationsLock(paths, fn) {
  await fs.mkdir(paths.root, { recursive: true });
  const lockPath = `${paths.automationsFile}.lock`;
  let handle = null;

  for (let i = 0; i < 40; i++) {
    try {
      handle = await fs.open(lockPath, 'wx');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > 15000) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 75));
    }
  }

  if (!handle) {
    throw new Error('Timed out waiting for the automations lock.');
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

async function updateAutomationRecordLocked(id, patchFn, paths) {
  const list = await loadAutomations(paths);
  const idx = list.findIndex((a) => a.id === id);
  if (idx === -1) return null;
  list[idx] = patchFn(list[idx]);
  await saveAutomations(list, paths);
  return list[idx];
}

export async function updateAutomationRecord(id, patchFn, paths = getRuntimePaths()) {
  return withAutomationsLock(paths, () => updateAutomationRecordLocked(id, patchFn, paths));
}

/**
 * The status and reason to store for a finished scheduled run. A run that comes back with
 * `status: 'error'` never threw — the agent loop caught the failure and returned it — so the
 * record has to carry `result.error` itself; otherwise the card says "error" and clears the
 * reason, wiping the previous attempt's explanation too. Only a completed run clears it.
 * Pure and unit-tested.
 */
export function runOutcome(result) {
  const status = String(result?.status || 'completed');
  const reason = status === 'completed' ? '' : result?.error;
  return { status, error: normalizeFailureReason(reason) };
}

/**
 * One line of at most 300 characters: the card can only say "error", and the macOS
 * notification is easy to miss, so the reason is kept with the record. Flattened because it
 * is rendered in a single status row.
 */
function normalizeFailureReason(reason) {
  const detail = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return detail || null;
}

/**
 * Record a scheduled run that threw before it could write its own completion record, so the
 * card cannot keep presenting the previous success as the latest state. Returns null when the
 * automation was deleted while the run was in flight.
 */
export async function recordAutomationFailure(id, paths = getRuntimePaths(), reason = '') {
  const detail = normalizeFailureReason(reason);
  return updateAutomationRecord(
    id,
    (cur) => ({
      ...cur,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'error',
      lastRunError: detail,
    }),
    paths
  );
}

const FREQUENCIES = new Set(['hourly', 'custom', 'daily']);

/**
 * Normalize a schedule PATCH from untrusted callers into launchd-safe values.
 * `allowAutoRun` is carried over when absent — PATCHing only the trigger time must not
 * silently revoke auto-run (the disable branch already keeps that contract). Hours and
 * minutes floor to integers, because launchd rejects `<integer>7.5</integer>` and a
 * failed load leaves the automation never firing. An unknown frequency falls back to
 * daily instead of being stored and displayed under a label the plist does not honour.
 * Pure and unit-tested.
 */
export function normalizeScheduleConfig(raw = {}, existing = null) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const time = (value, fallback, max) => {
    const n = Math.floor(Number(value ?? fallback));
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : fallback;
  };
  let intervalSeconds;
  if (cfg.intervalSeconds) {
    const n = Math.floor(Number(cfg.intervalSeconds));
    if (Number.isFinite(n) && n > 0) intervalSeconds = Math.max(300, n);
  }
  return {
    // This is a PATCH: leaving `enabled` out must not silently turn a live schedule off.
    enabled: cfg.enabled === undefined ? Boolean(existing?.schedule?.enabled) : Boolean(cfg.enabled),
    frequency: FREQUENCIES.has(cfg.frequency) ? cfg.frequency : 'daily',
    hour: time(cfg.hour, 9, 23),
    minute: time(cfg.minute, 0, 59),
    intervalSeconds,
    allowAutoRun:
      cfg.allowAutoRun === undefined ? Boolean(existing?.allowAutoRun) : Boolean(cfg.allowAutoRun),
  };
}

/**
 * Apply a schedule change and record it under one lock. Without this, two concurrent
 * reschedules can both read the old record, interleave their launchd writes, and leave the
 * stored schedule describing whichever request finished last rather than the current plist.
 */
export async function setAutomationSchedule(id, scheduleConfig, paths = getRuntimePaths(), launchctl = {}) {
  if (!isSafeAutomationId(id)) throw new Error('Invalid automation id.');
  return withAutomationsLock(paths, () => applyAutomationSchedule(id, scheduleConfig, paths, launchctl));
}

async function applyAutomationSchedule(
  id,
  scheduleConfig,
  paths,
  { unload = launchctlUnload, load = launchctlLoad } = {}
) {
  const initialList = await loadAutomations(paths);
  const existing = initialList.find((a) => a.id === id);
  if (!existing) {
    throw Object.assign(new Error(`Automation "${id}" not found.`), { statusCode: 404 });
  }

  const label = `com.localgravity.${id}`;
  const plistPath = path.join(paths.launchAgentsDir, `${label}.plist`);
  const schedulePayload = normalizeScheduleConfig(scheduleConfig, existing);
  const enabled = schedulePayload.enabled;

  // Keep the current agent so a failed rewrite or load cannot silently stop a schedule
  // while the stored record still advertises it.
  const previousPlist = await fs.readFile(plistPath, 'utf8').catch(() => null);
  await unload(plistPath);

  try {
    if (!enabled) {
      await fs.rm(plistPath, { force: true }).catch(() => {});
      return await updateAutomationRecordLocked(
        id,
        (cur) => ({
          ...cur,
          schedule: { enabled: false },
          allowAutoRun: Boolean(scheduleConfig?.allowAutoRun ?? cur.allowAutoRun),
        }),
        paths
      );
    }

    const logDir = path.join(paths.root, 'logs');
    await fs.mkdir(paths.launchAgentsDir, { recursive: true });
    await fs.mkdir(logDir, { recursive: true });

    const plist = buildLaunchAgentPlist({
      id,
      label,
      nodePath: await stableNodePath(),
      logDir,
      ...(schedulePayload.frequency === 'hourly'
        ? { intervalSeconds: 3600 }
        : schedulePayload.frequency === 'custom' && schedulePayload.intervalSeconds
          ? { intervalSeconds: schedulePayload.intervalSeconds }
          : { calendarInterval: { Hour: schedulePayload.hour, Minute: schedulePayload.minute } }),
    });

    await fs.writeFile(plistPath, plist, 'utf8');
    await load(plistPath);

    return await updateAutomationRecordLocked(
      id,
      (cur) => ({
        ...cur,
        schedule: schedulePayload,
        allowAutoRun: schedulePayload.allowAutoRun,
        plistPath,
      }),
      paths
    );
  } catch (err) {
    try {
      await unload(plistPath);
    } catch {
      // The new agent may not be loaded; still restore the previous plist below.
    }
    try {
      if (previousPlist == null) {
        await fs.rm(plistPath, { force: true });
      } else {
        await fs.writeFile(plistPath, previousPlist, 'utf8');
        await load(plistPath);
      }
    } catch {
      // Keep the original failure; rollback is best-effort.
    }
    throw err;
  }
}

// The arguments buildLaunchAgentPlist writes: Node, the runner script, --automation, the id.
const PROGRAM_RE =
  /(<key>ProgramArguments<\/key>\s*<array>\s*<string>)([^<]*)(<\/string>\s*<string>[^<]*\/cli-run\.mjs<\/string>\s*<string>--automation<\/string>\s*<string>)([^<]*)(<\/string>)/;

/**
 * Point scheduled automations at the current Node when the one they were created with is gone,
 * for example after a Homebrew upgrade; launchd cannot start them and reports nothing. Changes
 * only that path, and only in files this app wrote. Returns the repaired ids.
 */
export async function repairLaunchAgents(
  paths = getRuntimePaths(),
  { unload = launchctlUnload, load = launchctlLoad } = {}
) {
  return withAutomationsLock(paths, async () => {
    const repaired = [];
    for (const { id, schedule } of await loadAutomations(paths)) {
      if (!schedule?.enabled || !isSafeAutomationId(id)) continue;
      const plistPath = path.join(paths.launchAgentsDir, `com.localgravity.${id}.plist`);
      const plist = await fs.readFile(plistPath, 'utf8').catch(() => '');
      const program = PROGRAM_RE.exec(plist);
      if (!program || program[4] !== id) continue;
      const nodeIsGone = await fs.access(unescapeXml(program[2])).then(() => false, (err) => err.code === 'ENOENT');
      if (!nodeIsGone) continue;

      const nodePath = escapeXml(await stableNodePath());
      await unload(plistPath);
      try {
        await fs.writeFile(plistPath, plist.replace(program[0], () => program[1] + nodePath + program.slice(3).join('')), 'utf8');
        await load(plistPath);
        repaired.push(id);
      } catch {
        // Keep the old file, so that the next start tries again.
        await fs.writeFile(plistPath, plist, 'utf8').catch(() => {});
      }
    }
    return repaired;
  });
}

/**
 * Create or update an automation's saved record under the same lock as schedule changes.
 * A bare load/save pair here can overwrite a schedule that another request applied between
 * those two steps.
 */
export async function upsertAutomation(item, paths = getRuntimePaths()) {
  if (!isSafeAutomationId(item?.id)) throw new Error('Invalid automation id.');
  return withAutomationsLock(paths, async () => {
    const list = await loadAutomations(paths);
    const idx = list.findIndex((a) => a.id === item.id);
    if (idx === -1) {
      list.push({
        name: 'Saved Workflow',
        prompt: '',
        attachments: [],
        allowAutoRun: false,
        schedule: { enabled: false },
        createdAt: new Date().toISOString(),
        ...item,
      });
    } else {
      list[idx] = { ...list[idx], ...item };
    }
    await saveAutomations(list, paths);
    return list[idx];
  });
}

/**
 * Disable an automation's launch agent and remove its record under one lock. Deleting the
 * record first would orphan a still-scheduled agent if the disable step fails, leaving an
 * invisible workflow running after the user removed it.
 */
export async function deleteAutomation(id, paths = getRuntimePaths()) {
  if (!isSafeAutomationId(id)) throw new Error('Invalid automation id.');
  return withAutomationsLock(paths, async () => {
    const list = await loadAutomations(paths);
    if (!list.some((a) => a.id === id)) return false;
    await applyAutomationSchedule(id, { enabled: false }, paths);
    const remaining = (await loadAutomations(paths)).filter((a) => a.id !== id);
    await saveAutomations(remaining, paths);
    return true;
  });
}

export async function removeAllLaunchAgents(paths = getRuntimePaths()) {
  try {
    const entries = await fs.readdir(paths.launchAgentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith('com.localgravity.') && entry.name.endsWith('.plist')) {
        const full = path.join(paths.launchAgentsDir, entry.name);
        await launchctlUnload(full);
        await fs.rm(full, { force: true });
      }
    }
  } catch {
    // Ignore missing LaunchAgents dir
  }
}
