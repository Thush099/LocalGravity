import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRuntimePaths } from './state/paths.mjs';
import { atomicWriteJson } from './state/storage.mjs';

const execFileAsync = promisify(execFile);
const PER_APP_CACHE_TTL_MS = 25000;
let perAppCache = null;
// Coalesce per executor, not globally: a slow monitor run (for example a background
// briefing refresh) must not swallow a concurrent call using a different executor.
const perAppInFlightByExec = new WeakMap();

/**
 * Network & data-usage monitoring, entirely on-device and read-only. Per-app byte
 * counts come from `nettop`, whole-interface byte counters from `netstat -ib`, and
 * live throughput from a short timed download against Cloudflare's public speed
 * endpoint. Monthly totals are accumulated from counter deltas across samples, so they
 * survive reboots (the raw kernel counters reset whenever the Mac restarts).
 */

const SPEED_URL = 'https://speed.cloudflare.com/__down?bytes=52428800';
const HISTORY_MAX_DAYS = 62;
const EXEC_TIMEOUT_MS = 8000;

/**
 * Parse `nettop -P -L 1 -x -J bytes_in,bytes_out` output into per-process rows.
 * Lines look like `mDNSResponder.668,47408350,21873529,`; the header is
 * `,bytes_in,bytes_out,`. Each figure covers only the connections the process has open right
 * now: bytes from a closed connection leave it, and a process with none open has no row.
 */
export function parseNettop(text) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',');
    if (!parts[0]) continue; // header row has an empty first field
    const pidMatch = /^(.*)\.(\d+)$/.exec(parts[0]);
    const name = pidMatch ? pidMatch[1] : parts[0]; // drop the trailing .pid
    const pid = pidMatch ? Number(pidMatch[2]) : null;
    const bytesIn = Number(parts[1]) || 0;
    const bytesOut = Number(parts[2]) || 0;
    rows.push({ name, pid, bytesIn, bytesOut });
  }
  return rows;
}

/**
 * Parse `netstat -ib` link-level rows into per-interface byte counters. Only `<Link#N>`
 * rows carry real byte totals (the IP rows repeat them). The 7 counters
 * (Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll) are always the last 7 whitespace tokens,
 * so an optional link/MAC address before them does not shift the parse.
 */
export function parseNetstat(text) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.includes('<Link')) continue;
    const t = trimmed.split(/\s+/);
    if (t.length < 7) continue;
    const rawName = t[0];
    const bytesIn = Number(t[t.length - 5]) || 0;
    const bytesOut = Number(t[t.length - 2]) || 0;
    const up = !rawName.endsWith('*');
    rows.push({ interface: rawName.replace(/\*$/, ''), bytesIn, bytesOut, up });
  }
  return rows;
}

// Physical NICs only: loopback (lo0) is local traffic and VPN tunnels (utun) reuse the
// physical link, so counting either would misreport actual internet usage.
function isPhysicalInterface(name) {
  return /^(en|eth|wl|wlan)\d/i.test(name);
}

// nettop truncates long process names to ~15 chars ("DeepAI Code Helper" comes back as
// "DeepAI Code Hel"), but its .PID suffix is exact. Resolve each PID to the executable's
// base name once via `ps` so callers see real names, not cut-off ones. Returns an empty
// map on failure, which leaves the (truncated) nettop names as a graceful fallback.
async function processNamesByPid(execFileFn) {
  try {
    const { stdout } = await execFileFn('ps', ['-A', '-o', 'pid=,comm='], {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const map = new Map();
    for (const line of String(stdout ?? '').split('\n')) {
      const trimmed = line.trim();
      const sp = trimmed.indexOf(' ');
      if (sp < 1) continue;
      const pid = Number(trimmed.slice(0, sp));
      const comm = trimmed.slice(sp + 1).trim();
      const base = comm.split('/').pop() || comm;
      if (pid && base) map.set(pid, base);
    }
    return map;
  } catch {
    return new Map();
  }
}

/** Network usage per app over the connections it has open now, largest first. */
export async function perAppUsage({ limit = 12, execFileFn = execFileAsync, bypassCache = false } = {}) {
  const isDefaultExec = execFileFn === execFileAsync;
  if (!bypassCache && isDefaultExec && perAppCache && Date.now() - perAppCache.at < PER_APP_CACHE_TTL_MS) {
    return { ok: true, apps: perAppCache.apps.slice(0, limit) };
  }

  const inFlight = perAppInFlightByExec.get(execFileFn);
  if (inFlight) {
    const shared = await inFlight;
    return { ok: shared.ok, apps: shared.apps.slice(0, limit), ...(shared.error ? { error: shared.error } : {}) };
  }

  const run = (async () => {
    try {
      const [{ stdout }, pidNames] = await Promise.all([
        // -n skips looking up a name for every address, which can take 30 s. "external" leaves
        // out loopback, such as this app talking to Ollama.
        execFileFn('nettop', ['-n', '-P', '-L', '1', '-x', '-t', 'external', '-J', 'bytes_in,bytes_out'], {
          timeout: EXEC_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
        }),
        processNamesByPid(execFileFn),
      ]);
      const byName = new Map();
      for (const row of parseNettop(stdout)) {
        const name = (row.pid && pidNames.get(row.pid)) || row.name;
        const cur = byName.get(name) || { name, bytesIn: 0, bytesOut: 0 };
        cur.bytesIn += row.bytesIn;
        cur.bytesOut += row.bytesOut;
        byName.set(name, cur);
      }
      const apps = [...byName.values()]
        .map((a) => ({ ...a, total: a.bytesIn + a.bytesOut }))
        .filter((a) => a.total > 0)
        .sort((a, b) => b.total - a.total);
      if (isDefaultExec) {
        perAppCache = { at: Date.now(), apps };
      }
      return { ok: true, apps };
    } catch (err) {
      return { ok: false, apps: [], error: String(err?.message || err) };
    }
  })();
  perAppInFlightByExec.set(execFileFn, run);

  try {
    const result = await run;
    return { ok: result.ok, apps: result.apps.slice(0, limit), ...(result.error ? { error: result.error } : {}) };
  } finally {
    if (perAppInFlightByExec.get(execFileFn) === run) perAppInFlightByExec.delete(execFileFn);
  }
}

/** Raw per-interface byte counters (all link rows, including loopback). */
export async function interfaceCounters() {
  const { stdout } = await execFileAsync('netstat', ['-ibn'], { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  return parseNetstat(stdout);
}

/**
 * Bytes (in + out) per Wi-Fi and Ethernet interface since boot. One that is down keeps its
 * counter, so it stays in: leaving it out would look like a reset.
 */
async function physicalInterfaceBytes() {
  const rows = (await interfaceCounters()).filter((r) => isPhysicalInterface(r.interface));
  return Object.fromEntries(rows.map((r) => [r.interface, r.bytesIn + r.bytesOut]));
}

/** Total Wi-Fi and Ethernet bytes (in + out), cumulative since boot. */
export async function totalInterfaceBytes() {
  return sumValues(await physicalInterfaceBytes());
}

/**
 * Live throughput: stream from Cloudflare's speed endpoint across a few parallel
 * connections for a fixed window and report megabits per second actually moved.
 */
export async function speedTest({ seconds = 4, streams = 3 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  const start = Date.now();
  let bytes = 0;
  let failure = null;
  const one = async () => {
    let moved = 0;
    try {
      const res = await fetch(SPEED_URL, { signal: controller.signal });
      // A refused endpoint (403/500, captive portal) is not a measurement — reporting it
      // as "0.02 Mbps" made a broken probe indistinguishable from a dead connection.
      if (!res.ok) {
        failure = `Speed probe endpoint unavailable (HTTP ${res.status})`;
        return false;
      }
      const reader = res.body?.getReader?.();
      if (!reader) return false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const n = value?.byteLength || 0;
        moved += n;
        bytes += n;
      }
      return moved > 0;
    } catch {
      // Aborted at the window edge (expected) or a transient network error; whatever
      // bytes arrived still count toward the throughput measurement.
      return moved > 0;
    }
  };
  const settled = await Promise.all(Array.from({ length: Math.max(1, streams) }, one));
  clearTimeout(timer);
  const secs = Math.max((Date.now() - start) / 1000, 0.001);
  if (!settled.some(Boolean)) {
    return {
      ok: false,
      error: failure || 'Speed test could not download from the probe endpoint.',
      megabytes: 0,
      seconds: +secs.toFixed(2),
      mbps: 0,
      streams,
    };
  }
  return {
    ok: true,
    megabytes: +(bytes / 1e6).toFixed(2),
    seconds: +secs.toFixed(2),
    mbps: +((bytes * 8) / secs / 1e6).toFixed(2),
    streams,
  };
}

function sumValues(totals) {
  return Object.values(totals || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

function usageStateFile(stateFile) {
  return stateFile || path.join(getRuntimePaths().root, 'network-usage.json');
}

function monthKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function dayKey(d) {
  return `${monthKey(d)}-${String(d.getDate()).padStart(2, '0')}`;
}

export function emptyState() {
  return {
    month: monthKey(new Date()),
    day: dayKey(new Date()),
    countedSince: Date.now(),
    lastInterfaces: {},
    lastApps: {},
    monthTotal: 0,
    dayTotal: 0,
    apps: {},
    history: {},
  };
}

/**
 * Bytes moved since the last sample, per interface so that one going away cannot look like all
 * of them resetting. A counter that ran backwards restarted from zero (a reboot, or a USB
 * adapter plugged in again). An interface seen for the first time only sets its baseline.
 */
function interfaceUsage(last, interfaces) {
  let grown = 0;
  let restarted = 0;
  for (const [name, bytes] of Object.entries(interfaces)) {
    if (last[name] == null) continue;
    if (bytes >= last[name]) grown += bytes - last[name];
    else restarted += bytes;
  }
  return { grown, restarted };
}

/**
 * Fold one usage sample's counters into the running state. Pure and testable: takes the
 * current counter of each interface plus the per-app figures and a timestamp, and returns
 * the updated state. First sight of an interface or an app seeds a zero baseline so existing
 * bytes are never miscounted as new usage. Pass `apps: null` when the per-app reading failed.
 */
export function foldUsageSample(state, { interfaces = {}, apps = [] } = {}, now = new Date()) {
  const month = monthKey(now);
  const day = dayKey(now);
  const { grown, restarted } = interfaceUsage(state.lastInterfaces, interfaces);

  // Roll the counters over BEFORE counting. A sample that straddles midnight (or
  // the first of the month) carries the bytes moved in the old period, so a plain rollover
  // dropped them: the last minutes of yesterday vanished from the daily history and the
  // total the month reported came up short. Bank the leftover first, then re-baseline.
  if (state.day !== day || state.month !== month) {
    if (grown > 0 && state.day) {
      state.history[state.day] = (state.history[state.day] || 0) + grown;
      // Same month, new day: the month total survives the day roll, so add the carry to it.
      // New month: the total is reset below and the carry stays in the history only.
      if (state.month === month) state.monthTotal = (state.monthTotal || 0) + grown;
    }
    // Reset BEFORE finishSample adds the post-rollover deltas: the other way round, a new
    // month wiped the bytes that legitimately happened after midnight.
    if (state.month !== month) {
      state.month = month;
      state.monthTotal = 0;
      state.countedSince = now.getTime();
      state.apps = {}; // per-app month-to-date resets with the month
    }
    if (state.day !== day) {
      state.day = day;
      state.dayTotal = 0;
    }
    return finishSample(state, apps, interfaces, now);
  }

  const delta = grown + restarted;
  state.monthTotal += delta;
  state.dayTotal += delta;
  state.history[day] = (state.history[day] || 0) + delta;
  return finishSample(state, apps, interfaces, now);
}

/**
 * Shared tail of a sample fold: per-app deltas, the baseline for the next sample, and the
 * bounded history. Split out so the rollover path above folds the same way as a normal one.
 */
function finishSample(state, apps, interfaces, now) {
  if (apps) {
    const currentApps = new Map(apps.map((app) => [app.name, app.total]));
    for (const [name, cur] of currentApps) {
      // First sight of an app seeds a baseline (delta 0), matching the interface counter,
      // so a long-running app's pre-existing bytes are never miscounted as this month's.
      // A smaller figure means a connection closed; the rest of it was counted before.
      const appDelta = Math.max(0, cur - (state.lastApps[name] ?? cur));
      state.apps[name] = (state.apps[name] || 0) + appDelta;
    }
    state.lastApps = Object.fromEntries(currentApps);
  }
  // Keep the baseline of an interface that is missing now; it may come back.
  state.lastInterfaces = { ...state.lastInterfaces, ...interfaces };
  state.lastSample = now.getTime();

  // Keep the daily history bounded to roughly two months.
  const keys = Object.keys(state.history).sort();
  for (const key of keys.slice(0, Math.max(0, keys.length - HISTORY_MAX_DAYS))) delete state.history[key];
  return state;
}

const NETTOP_NAME_CHARS = 15;

/**
 * Before process names were resolved from nettop's .pid, long names were folded into the
 * running totals cut off at 15 chars, so a key like "DeepAI Code Hel" sat next to its full
 * form "DeepAI Code Helper" and split a month's totals across both spellings. Fold each
 * key of exactly that length into the full name that starts with it; a shorter key is a whole
 * name. Pure: mutates and returns state.
 */
export function reconcileAppNames(state, apps = []) {
  const fullNames = [...new Set(apps.map((a) => a.name))];
  const rename = new Map();
  for (const bucket of [state.apps, state.lastApps]) {
    for (const key of Object.keys(bucket || {})) {
      if (key.length !== NETTOP_NAME_CHARS || fullNames.includes(key) || rename.has(key)) continue;
      const match = fullNames.find((f) => f.startsWith(key) && f !== key);
      if (match) rename.set(key, match);
    }
  }
  for (const [from, to] of rename) {
    if (state.apps && from in state.apps) {
      state.apps[to] = (state.apps[to] || 0) + state.apps[from];
      delete state.apps[from];
    }
    if (state.lastApps && from in state.lastApps) {
      // lastApps holds cumulative counter baselines, not additive deltas: keep the
      // destination's own baseline if it already exists, else carry the old one over.
      if (state.lastApps[to] == null) state.lastApps[to] = state.lastApps[from];
      delete state.lastApps[from];
    }
  }
  return state;
}

/**
 * Older files kept one baseline for all interfaces together, so Wi-Fi going off or an adapter
 * being unplugged could count everything since boot again. Nothing in the file shows whether
 * that happened: keep the recorded days and count this month's totals afresh.
 */
function upgradeUsageState(saved) {
  return saved.lastInterfaces ? saved : { history: saved.history || {} };
}

/**
 * Record one live usage sample: gather current interface + per-app counters and fold
 * them into the persisted running totals.
 */
export async function recordNetworkSample({ stateFile } = {}) {
  const file = usageStateFile(stateFile);
  const interfaces = await physicalInterfaceBytes();
  const { ok, apps } = await perAppUsage({ limit: 400 });

  let state = emptyState();
  try {
    state = { ...emptyState(), ...upgradeUsageState(JSON.parse(await fs.readFile(file, 'utf8'))) };
  } catch {
    // No prior state yet — first sample seeds the baseline with a zero delta.
  }

  reconcileAppNames(state, apps);
  state = foldUsageSample(state, { interfaces, apps: ok ? apps : null }, new Date());

  await atomicWriteJson(file, state);
  return { ok: true, monthTotal: state.monthTotal, dayTotal: state.dayTotal };
}

/**
 * This month and today so far. `monthTotal` is all Wi-Fi and Ethernet traffic, local network
 * included, counted since `countedSince`. `tracedTotal` is the part seen on an app's open
 * connections, and `untracedTotal` is the rest: mostly connections that opened and closed
 * between two samples.
 */
export async function networkUsageSummary({ stateFile, now = new Date() } = {}) {
  const file = usageStateFile(stateFile);
  let state = {};
  try {
    state = upgradeUsageState(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch {
    // Nothing recorded yet.
  }
  // The file still describes the last sample, which may be from yesterday or last month.
  const sameMonth = state.month === monthKey(now);
  const monthTotal = (sameMonth && state.monthTotal) || 0;
  const apps = Object.entries((sameMonth && state.apps) || {})
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => b.total - a.total);
  const tracedTotal = sumValues(sameMonth && state.apps);
  return {
    ok: true,
    month: monthKey(now),
    monthTotal,
    tracedTotal,
    untracedTotal: Math.max(0, monthTotal - tracedTotal),
    countedSince: (sameMonth && state.countedSince) || null,
    dayTotal: (state.day === dayKey(now) && state.dayTotal) || 0,
    apps,
    history: state.history || {},
    lastSample: state.lastSample || null,
  };
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/**
 * Gather a fresh usage sample and render a readable report: month/day totals, per-app
 * top talkers, and the raw per-interface counter totals since boot.
 */
export async function networkUsageReport({ include_apps = true, limit = 8 } = {}) {
  await recordNetworkSample();
  const summary = await networkUsageSummary();
  const appsRes = include_apps ? await perAppUsage({ limit: Math.min(Number(limit) || 8, 25) }) : { apps: [] };
  const interfaces = (await interfaceCounters()).filter((r) => r.up && isPhysicalInterface(r.interface));
  const activeInterfaces = interfaces.filter((r) => r.bytesIn + r.bytesOut > 0);

  const lines = [];
  lines.push(`Network usage — this month: ${formatBytes(summary.monthTotal)} · today: ${formatBytes(summary.dayTotal)}`);
  lines.push('(all Wi-Fi and Ethernet traffic, including the local network)');
  if (appsRes.apps.length > 0) {
    lines.push('', 'Top talkers (connections open right now):');
    for (const a of appsRes.apps) lines.push(`  ${formatBytes(a.total).padStart(9)}  ${a.name}`);
  }
  if (summary.apps.length > 0) {
    lines.push('', `Most data this month (${formatBytes(summary.tracedTotal)} could be traced to an app):`);
    for (const a of summary.apps.slice(0, Math.min(Number(limit) || 8, 25))) {
      lines.push(`  ${formatBytes(a.total).padStart(9)}  ${a.name}`);
    }
  }
  lines.push('', 'Kernel interface counters since boot (reset on restart):');
  for (const r of activeInterfaces) lines.push(`  ${r.interface}: ${formatBytes(r.bytesIn + r.bytesOut)}`);
  return lines.join('\n');
}

/** Render a one-line speed-test result. */
export async function speedTestReport({ seconds } = {}) {
  const r = await speedTest({ seconds });
  if (!r.ok) return `Speed test failed: ${r.error}`;
  return `Internet speed: ${r.mbps} Mbps down — moved ${r.megabytes} MB in ${r.seconds}s across ${r.streams} streams.`;
}