import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseNettop,
  parseNetstat,
  emptyState,
  foldUsageSample,
  reconcileAppNames,
  perAppUsage,
  networkUsageSummary,
} from '../backend/network-monitor.mjs';

test('parseNettop splits name.pid rows and skips the header', () => {
  const rows = parseNettop(
    ',bytes_in,bytes_out,\nmDNSResponder.668,47408350,21873529,\nSafari.1204,1000,2000,\n',
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { name: 'mDNSResponder', pid: 668, bytesIn: 47408350, bytesOut: 21873529 });
  assert.deepEqual(rows[1], { name: 'Safari', pid: 1204, bytesIn: 1000, bytesOut: 2000 });
});

test('parseNettop tolerates pid-less names, garbage numbers, and blank input', () => {
  const rows = parseNettop('kernel_task,abc,\n\n  \nplain-name,,\n');
  assert.deepEqual(rows[0], { name: 'kernel_task', pid: null, bytesIn: 0, bytesOut: 0 });
  assert.deepEqual(rows[1], { name: 'plain-name', pid: null, bytesIn: 0, bytesOut: 0 });
  assert.deepEqual(parseNettop(''), []);
  assert.deepEqual(parseNettop(undefined), []);
});

test('parseNetstat reads only link rows and the last-7 counter layout', () => {
  const text = [
    'Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
    'en0   1500  <Link#4>    aa:bb:cc:dd:ee:ff 12345     0   987654321    23456     0    87654321     0',
    'en0   1500  fe80::abcd  fe80::1%en0       999       0   111         888      0    222         0',
    'lo0   16384 <Link#1>                      10        0   20          30       0    40          0',
  ].join('\n');
  const rows = parseNetstat(text);
  assert.equal(rows.length, 2, 'IP rows repeat link counters and must be skipped');
  assert.deepEqual(rows[0], { interface: 'en0', bytesIn: 987654321, bytesOut: 87654321, up: true });
  assert.deepEqual(rows[1], { interface: 'lo0', bytesIn: 20, bytesOut: 40, up: true });
});

test('parseNetstat marks starred interfaces down and strips the marker', () => {
  const rows = parseNetstat('en5*  1500 <Link#9>  aa:bb 1 0 100 2 0 200 0');
  assert.deepEqual(rows, [{ interface: 'en5', bytesIn: 100, bytesOut: 200, up: false }]);
  assert.deepEqual(parseNetstat(''), []);
});

test('emptyState seeds a zeroed month/day window', () => {
  const state = emptyState();
  assert.match(state.month, /^\d{4}-\d{2}$/);
  assert.match(state.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(state.lastTotal, null);
  assert.equal(state.monthTotal, 0);
  assert.equal(state.dayTotal, 0);
  assert.deepEqual(state.apps, {});
  assert.deepEqual(state.history, {});
});

test('foldUsageSample seeds zero baselines on first sight and accumulates deltas', () => {
  const now = new Date('2026-03-10T12:00:00');
  let state = foldUsageSample(emptyState(), { total: 5000, apps: [{ name: 'Safari', total: 3000 }] }, now);
  assert.equal(state.monthTotal, 0, 'first sample only seeds the baseline');
  assert.equal(state.dayTotal, 0);
  assert.equal(state.apps.Safari, 0, 'first app sighting must not count pre-existing bytes');

  state = foldUsageSample(state, { total: 8000, apps: [{ name: 'Safari', total: 6500 }] }, now);
  assert.equal(state.monthTotal, 3000);
  assert.equal(state.dayTotal, 3000);
  assert.equal(state.apps.Safari, 3500);
  assert.equal(state.history['2026-03-10'], 3000);
  assert.equal(state.lastSample, now.getTime());
});

test('foldUsageSample treats a counter running backwards as a reset', () => {
  const now = new Date('2026-03-10T12:00:00');
  let state = foldUsageSample(emptyState(), { total: 9000, apps: [{ name: 'X', total: 700 }] }, now);
  state = foldUsageSample(state, { total: 400, apps: [{ name: 'X', total: 50 }] }, now);
  assert.equal(state.monthTotal, 400, 'rebooted counter value becomes the new delta');
  assert.equal(state.apps.X, 50);
});

test('foldUsageSample rolls months and days at the right boundaries', () => {
  const day1 = new Date('2026-03-31T23:00:00');
  let state = foldUsageSample(emptyState(), { total: 100 }, day1);
  state = foldUsageSample(state, { total: 250 }, day1);
  assert.equal(state.dayTotal, 150);
  assert.equal(state.apps.Counted, undefined);

  const nextDay = new Date('2026-04-01T01:00:00');
  state.lastApps = { App: 100 };
  state.apps.Previous = 999; // last month's accumulated total
  state = foldUsageSample(state, { total: 300, apps: [{ name: 'App', total: 130 }] }, nextDay);
  assert.equal(state.dayTotal, 50, 'day total resets across midnight');
  assert.equal(state.monthTotal, 50, 'month total resets, then folds only the new delta');
  assert.equal(state.apps.Previous, undefined, 'per-app month totals reset on month rollover');
  assert.equal(state.apps.App, 30, 'per-app deltas still count in the new month');
});

test('foldUsageSample keeps daily history bounded to two months', () => {
  let state = emptyState();
  const base = new Date('2026-01-01T12:00:00').getTime();
  for (let i = 0; i < 80; i += 1) {
    state = foldUsageSample(state, { total: i * 100 }, new Date(base + i * 86400000));
  }
  const keys = Object.keys(state.history);
  assert.equal(keys.length, 62);
  assert.ok(!keys.includes('2026-01-01'), 'oldest days are evicted');
  assert.ok(keys.includes('2026-03-11'), 'newest days are kept');
});

test('reconcileAppNames folds truncated keys into their full names', () => {
  const state = {
    apps: { 'DeepAI Code Hel': 50, 'Full App': 10 },
    lastApps: { 'DeepAI Code Hel': 900 },
  };
  reconcileAppNames(state, [{ name: 'DeepAI Code Helper', total: 1200 }, { name: 'Full App', total: 30 }]);
  assert.deepEqual(state.apps, { 'DeepAI Code Helper': 50, 'Full App': 10 }, 'deltas are summed');
  assert.deepEqual(state.lastApps, { 'DeepAI Code Helper': 900 }, 'the truncated baseline carries to the full name');
});

test('reconcileAppNames preserves an existing destination baseline', () => {
  const state = { apps: {}, lastApps: { 'Saf': 100, 'Safari': 400 } };
  reconcileAppNames(state, [{ name: 'Safari', total: 500 }]);
  assert.deepEqual(state.lastApps, { Safari: 400 }, 'the full name keeps its own baseline');
});

test('perAppUsage resolves truncated names via ps and aggregates by resolved name', async () => {
  const calls = [];
  const execFileFn = async (cmd, args) => {
    calls.push(cmd);
    if (cmd === 'nettop') {
      return {
        stdout: ',bytes_in,bytes_out,\nDeepAI Code Hel.4242,100,50,\nDeepAI Code Hel.4243,10,5,\nSafari.77,5,5,\nzero.9,,,\n',
      };
    }
    assert.equal(cmd, 'ps');
    return { stdout: '4242 DeepAI Code Helper\n4243 /Applications/DeepAI Code Helper\n77 Safari\n' };
  };
  const result = await perAppUsage({ execFileFn, bypassCache: true });
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.total]),
    [['DeepAI Code Helper', 165], ['Safari', 10]],
    'same resolved executable name aggregates across pids; zero-total apps drop; largest first',
  );
  assert.deepEqual(calls.sort(), ['nettop', 'ps']);
});

test('perAppUsage surfaces exec failures without throwing', async () => {
  const execFileFn = async () => {
    throw new Error('nettop unavailable');
  };
  const result = await perAppUsage({ execFileFn, bypassCache: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.apps, []);
  assert.match(result.error, /nettop unavailable/);
});

test('perAppUsage honors the limit on cached and fresh results', async () => {
  const execFileFn = async (cmd) => {
    if (cmd === 'ps') return { stdout: '' };
    const rows = Array.from({ length: 6 }, (_, i) => `app${i}.${100 + i},${(6 - i) * 1000},0,`).join('\n');
    return { stdout: `,bytes_in,bytes_out,\n${rows}\n` };
  };
  const all = await perAppUsage({ execFileFn, bypassCache: true });
  assert.equal(all.apps.length, 6);
  const limited = await perAppUsage({ execFileFn, bypassCache: true, limit: 2 });
  assert.equal(limited.apps.length, 2);
  assert.equal(limited.apps[0].name, 'app0', 'the largest talkers survive the limit');
});

test('networkUsageSummary reports persisted state or an honest empty default', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-net-'));
  const stateFile = path.join(dir, 'nested', 'usage.json');
  try {
    const empty = await networkUsageSummary({ stateFile });
    assert.equal(empty.ok, true);
    assert.equal(empty.monthTotal, 0);
    assert.deepEqual(empty.apps, []);

    const state = {
      ...emptyState(),
      monthTotal: 1234,
      dayTotal: 56,
      apps: { b: 2, a: 9 },
      history: { '2026-05-01': 7 },
      lastSample: 111,
    };
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify(state));
    const summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.monthTotal, 1234);
    assert.equal(summary.dayTotal, 56);
    assert.deepEqual(summary.apps, [{ name: 'a', total: 9 }, { name: 'b', total: 2 }]);
    assert.deepEqual(summary.history, { '2026-05-01': 7 });
    assert.equal(summary.lastSample, 111);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
