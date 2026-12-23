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
  networkUsageSummary,
  perAppUsage,
  reconcileAppNames,
  recordNetworkSample,
  speedTest,
  speedTestReport,
} from '../backend/network-monitor.mjs';

// These fixtures are the real, unedited output of `nettop -P -L 1 -x -J bytes_in,bytes_out`
// and `netstat -ib` captured from macOS, so the parsers are pinned to actual formats.

const NETTOP_FIXTURE = `,bytes_in,bytes_out,
launchd.1,0,0,
apsd.583,17395,169214,
mDNSResponder.668,47408350,21873529,
airportd.677,0,0,
`;

const NETSTAT_FIXTURE = `Name       Mtu   Network       Address      Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      14383473     0 33035912167 14383473     0 33035912167     0
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
en0        1500  <Link#12>   7e:33:d1:ee:c5:89 54230988     0 49997564920 43571281     0 39940764834     0
en0        1500  172.20.10/28  172.20.10.4     54230988     - 49997564920 43571281     - 39940764834     -
`;

test('parseNettop reads per-process bytes and strips the .pid suffix', () => {
  const rows = parseNettop(NETTOP_FIXTURE);
  assert.equal(rows.length, 4);
  const dns = rows.find((r) => r.name === 'mDNSResponder');
  assert.ok(dns, 'process name is captured without its pid');
  assert.equal(dns.bytesIn, 47408350);
  assert.equal(dns.bytesOut, 21873529);
  assert.ok(!rows.some((r) => r.name.includes('.')), 'no .pid remains in any name');
  const apsd = rows.find((r) => r.name === 'apsd');
  assert.equal(apsd.bytesIn, 17395);
});

test('parseNettop ignores the header and empty input', () => {
  assert.equal(parseNettop('').length, 0);
  const onlyHeader = parseNettop(',bytes_in,bytes_out,\n');
  assert.equal(onlyHeader.length, 0);
});

test('parseNetstat reads link-level byte counters regardless of a MAC address', () => {
  const rows = parseNetstat(NETSTAT_FIXTURE);
  const en0 = rows.find((r) => r.interface === 'en0' && r.up);
  assert.ok(en0, 'en0 link row is captured');
  assert.equal(en0.bytesIn, 49997564920);
  assert.equal(en0.bytesOut, 39940764834);
  const lo0 = rows.find((r) => r.interface === 'lo0');
  assert.equal(lo0.bytesIn, 33035912167, 'loopback row parses (address-less) correctly');
});

test('parseNetstat flags down interfaces and drops the trailing *', () => {
  const rows = parseNetstat(NETSTAT_FIXTURE);
  const gif0 = rows.find((r) => r.interface === 'gif0');
  assert.ok(gif0, 'down interface is captured');
  assert.equal(gif0.up, false);
  assert.ok(!gif0.interface.includes('*'));
  // The IP-layer en0 row repeats the byte counters; only the <Link> row is counted, so
  // en0 appears exactly once in the parsed output.
  assert.equal(rows.filter((r) => r.interface === 'en0').length, 1);
});

test('foldUsageSample seeds a zero baseline so pre-existing bytes are not miscounted as new usage', () => {
  const now = new Date();
  let state = emptyState();
  // A long-running app already at 200 MB must not register 200 MB as this month's usage.
  state = foldUsageSample(state, { interfaces: { en0: 1000 }, apps: [{ name: 'Safari', total: 200 }] }, now);
  assert.equal(state.monthTotal, 0, 'first sample seeds the interface baseline with zero delta');
  assert.equal(state.apps.Safari, 0, 'first sample seeds the app baseline with no inflation');
  // Real growth between samples is what counts.
  state = foldUsageSample(state, { interfaces: { en0: 1500 }, apps: [{ name: 'Safari', total: 260 }] }, now);
  assert.equal(state.monthTotal, 500, 'interface delta accumulates across samples');
  assert.equal(state.apps.Safari, 60, 'app delta accumulates across samples');
});

test('foldUsageSample treats a backwards counter (reboot) as a reset and keeps counting', () => {
  const now = new Date();
  let state = emptyState();
  state = foldUsageSample(state, { interfaces: { en0: 5000 }, apps: [{ name: 'Safari', total: 900 }] }, now);
  // After a reboot the kernel counter restarts near zero.
  state = foldUsageSample(state, { interfaces: { en0: 40 }, apps: [{ name: 'Safari', total: 15 }] }, now);
  assert.equal(state.monthTotal, 40, 'post-reset value becomes the new interface delta');
  // nettop only lists open connections, so an app's figure also falls when one closes. That
  // cannot be told apart from an app restart, and what is left was already counted.
  assert.equal(state.apps.Safari, 0, 'a smaller app figure adds nothing');
});

test('foldUsageSample resets per-app month totals on month rollover', () => {
  const jan = new Date(2026, 0, 15);
  let state = emptyState();
  state = foldUsageSample(state, { interfaces: { en0: 100 }, apps: [{ name: 'Safari', total: 50 }] }, jan);
  state = foldUsageSample(state, { interfaces: { en0: 300 }, apps: [{ name: 'Safari', total: 120 }] }, jan);
  assert.equal(state.apps.Safari, 70);
  assert.equal(state.monthTotal, 200);
  // Roll into February: month and per-app buckets reset, baselines carry over.
  const feb = new Date(2026, 1, 2);
  state = foldUsageSample(state, { interfaces: { en0: 350 }, apps: [{ name: 'Safari', total: 150 }] }, feb);
  assert.equal(state.month, '2026-02');
  // The 200→350 delta precedes the rollover, so it is banked to January and February starts
  // from the new baseline instead of absorbing a delta that predates the month.
  assert.equal(state.monthTotal, 0, 'February starts at zero');
  assert.equal(state.history['2026-01-15'], 250, 'January keeps the delta before midnight');
  assert.equal(state.apps.Safari, 30, 'per-app bucket counts only post-rollover bytes');
  state = foldUsageSample(state, { interfaces: { en0: 400 }, apps: [{ name: 'Safari', total: 180 }] }, feb);
  assert.equal(state.monthTotal, 50, 'only post-rollover bytes count toward February');
  assert.equal(state.apps.Safari, 60, 'per-app bucket keeps growing from the new baseline');
});

test('a sample that straddles midnight is banked to the day it moved the bytes', () => {
  // The counter only ever reports a running total, so the sample taken just after midnight
  // carries the last stretch of yesterday. A plain rollover threw that stretch away: the
  // day's bar in the chart came up short and the month total never saw it.
  let state = emptyState();
  const lateNight = new Date(2026, 0, 15, 23, 50);
  state = foldUsageSample(state, { interfaces: { en0: 1000 } }, lateNight);
  state = foldUsageSample(state, { interfaces: { en0: 4000 } }, lateNight);
  assert.equal(state.history['2026-01-15'], 3000);

  const justAfterMidnight = new Date(2026, 0, 16, 0, 5);
  state = foldUsageSample(state, { interfaces: { en0: 5500 } }, justAfterMidnight);
  assert.equal(state.history['2026-01-15'], 4500, 'the straddling bytes land on the day they moved');
  assert.equal(state.day, '2026-01-16');
  assert.equal(state.dayTotal, 0, 'the new day starts empty');
  assert.equal(state.monthTotal, 4500, 'the month keeps them');

  // The next sample of the new day counts normally from the new baseline.
  state = foldUsageSample(state, { interfaces: { en0: 6000 } }, new Date(2026, 0, 16, 0, 10));
  assert.equal(state.history['2026-01-16'], 500);
  assert.equal(state.monthTotal, 5000);
});

test('per-app byte counts also cross the day rollover instead of vanishing', () => {
  let state = emptyState();
  const late = new Date(2026, 0, 15, 23, 55);
  // First sight of an app seeds a baseline, so its bytes only start counting from 400.
  state = foldUsageSample(state, { interfaces: { en0: 1000 }, apps: [{ name: 'Safari', total: 400 }] }, late);
  state = foldUsageSample(state, { interfaces: { en0: 3000 }, apps: [{ name: 'Safari', total: 900 }] }, late);
  assert.equal(state.apps.Safari, 500);
  // 900 → 1200 for Safari happened before midnight; the reset must not throw it away.
  state = foldUsageSample(state, { interfaces: { en0: 3500 }, apps: [{ name: 'Safari', total: 1200 }] },
    new Date(2026, 0, 16, 0, 5));
  assert.equal(state.apps.Safari, 800, 'the same-month day roll counts the per-app stretch once');
  assert.equal(state.history['2026-01-15'], 2500);
  assert.equal(state.history['2026-01-16'] || 0, 0);
  state = foldUsageSample(state, { interfaces: { en0: 3700 }, apps: [{ name: 'Safari', total: 1300 }] },
    new Date(2026, 0, 16, 0, 10));
  assert.equal(state.apps.Safari, 900, 'and keeps counting from there');
});

test('a month rollover keeps the bytes that happened before midnight', () => {
  let state = emptyState();
  const jan = new Date(2026, 0, 31, 23, 55);
  state = foldUsageSample(state, { interfaces: { en0: 100 } }, jan);
  state = foldUsageSample(state, { interfaces: { en0: 900 } }, jan);

  // First sample of February: 900 → 1200 happened before midnight, so it belongs to January.
  state = foldUsageSample(state, { interfaces: { en0: 1200 } }, new Date(2026, 1, 1, 0, 5));
  assert.equal(state.month, '2026-02');
  assert.equal(state.history['2026-01-31'], 1100, 'January keeps its last seconds');
  assert.equal(state.monthTotal, 0, 'February starts clean');

  state = foldUsageSample(state, { interfaces: { en0: 1500 } }, new Date(2026, 1, 1, 0, 10));
  assert.equal(state.monthTotal, 300, 'only post-midnight bytes count toward February');
  assert.equal(state.history['2026-02-01'], 300);
});

test('a counter reset across a rollover is not banked as usage', () => {
  // A reboot between the last sample and the new day resets the interface counter; the
  // smaller reading must not produce a negative or a bogus carry.
  let state = emptyState();
  state = foldUsageSample(state, { interfaces: { en0: 5000 } }, new Date(2026, 0, 15, 23, 50));
  state = foldUsageSample(state, { interfaces: { en0: 10 } }, new Date(2026, 0, 16, 0, 5));
  assert.equal(state.history['2026-01-15'] || 0, 0);
  assert.equal(state.dayTotal, 0);
  assert.equal(state.lastInterfaces.en0, 10);
});

test('perAppUsage resolves full process names via the pid (nettop truncates them)', async () => {
  // nettop returns "DeepAI Code Hel.100" — the name is cut to 15 chars but the .pid is exact.
  const execFileFn = async (cmd) => {
    if (cmd === 'nettop') return { stdout: ',bytes_in,bytes_out,\nDeepAI Code Hel.100,1000,2000,\nnode.200,5,5,\n' };
    if (cmd === 'ps') {
      return {
        stdout:
          '  100 /Applications/DeepAI Code.app/Contents/MacOS/DeepAI Code Helper\n  200 /usr/local/bin/node\n',
      };
    }
    return { stdout: '' };
  };
  const res = await perAppUsage({ execFileFn, bypassCache: true, limit: 10 });
  assert.equal(res.ok, true);
  const names = res.apps.map((a) => a.name);
  assert.ok(names.includes('DeepAI Code Helper'), 'full name resolved from the pid');
  assert.ok(names.includes('node'), 'already-short name is preserved');
  assert.ok(!names.includes('DeepAI Code Hel'), 'truncated nettop name is replaced');
  const helper = res.apps.find((a) => a.name === 'DeepAI Code Helper');
  assert.equal(helper.total, 3000, 'the truncated row\u2019s bytes land under the full name');
});

test('reconcileAppNames folds truncated nettop names into their full-name bucket', () => {
  const state = {
    apps: { 'DeepAI Code Hel': 2000, node: 10 },
    lastApps: { 'DeepAI Code Hel': 5000, node: 5 },
  };
  reconcileAppNames(state, [{ name: 'DeepAI Code Helper' }, { name: 'node' }]);
  assert.deepEqual(state.apps, { 'DeepAI Code Helper': 2000, node: 10 });
  assert.deepEqual(state.lastApps, { 'DeepAI Code Helper': 5000, node: 5 });

  // Already-full names and keys with no live match are left alone.
  const clean = { apps: { Safari: 100 }, lastApps: { Safari: 9 } };
  reconcileAppNames(clean, [{ name: 'Safari' }]);
  assert.deepEqual(clean.apps, { Safari: 100 });
  assert.deepEqual(clean.lastApps, { Safari: 9 });
});

test('reconcileAppNames only treats a name nettop could have cut short as a cut-off name', () => {
  const state = { apps: { Mail: 9000 }, lastApps: { Mail: 9000 } };
  reconcileAppNames(state, [{ name: 'MailTimelineWidget' }]);
  assert.deepEqual(state.apps, { Mail: 9000 }, 'an app that quit keeps its own total');
});

test('an interface that goes down or is unplugged is not counted again from zero', () => {
  const now = new Date(2026, 0, 15, 12);
  const GB = 1024 ** 3;
  let state = foldUsageSample(emptyState(), { interfaces: { en0: 58 * GB, en6: 2 * GB } }, now);
  // The USB adapter is unplugged, so its row disappears while Wi-Fi keeps counting.
  state = foldUsageSample(state, { interfaces: { en0: 59 * GB } }, now);
  assert.equal(state.monthTotal, GB, 'only the new Wi-Fi traffic counts');
  // Plugged in again, its own counter restarts from zero.
  state = foldUsageSample(state, { interfaces: { en0: 59 * GB, en6: 1000 } }, now);
  assert.equal(state.monthTotal, GB + 1000);
});

test('a failed per-app reading keeps the baselines for the next one', () => {
  const now = new Date(2026, 0, 15, 12);
  let state = foldUsageSample(emptyState(), { apps: [{ name: 'Safari', total: 100 }] }, now);
  state = foldUsageSample(state, { apps: null }, now);
  state = foldUsageSample(state, { apps: [{ name: 'Safari', total: 400 }] }, now);
  assert.equal(state.apps.Safari, 300, 'nothing moved around the failed reading is lost');
});

/** Run fn with stand-ins for the macOS commands. `set` changes what one of them prints. */
async function withFakeCommands(fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-network-fake-'));
  const bin = path.join(home, 'bin');
  const originalPath = process.env.PATH;
  const set = async (command, output) => {
    await fs.writeFile(path.join(bin, command), `#!/bin/sh\ncat <<'EOF'\n${output}\nEOF\n`, { mode: 0o755 });
  };
  try {
    await fs.mkdir(bin);
    await set('nettop', ',bytes_in,bytes_out,');
    await set('ps', '1 /sbin/launchd');
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;
    await fn({ set, stateFile: path.join(home, 'network-usage.json') });
  } finally {
    process.env.PATH = originalPath;
    await fs.rm(home, { recursive: true, force: true });
  }
}

const netstatRow = (name, bytes) => `${name} 1500 <Link#1> 00:11:22:33:44:55 1 0 ${bytes} 1 0 0 0`;

test('interface counters are read without looking up names', async () => {
  await withFakeCommands(async ({ set, stateFile }) => {
    // Looking up each address can take seconds, and only the byte counters are used.
    for (const bytes of [100, 250]) {
      await set('netstat', `EOF\n[ "$1" = -ibn ] && echo '${netstatRow('en0', bytes)}'\ncat <<'EOF'`);
      await recordNetworkSample({ stateFile });
    }
    assert.equal((await networkUsageSummary({ stateFile })).monthTotal, 150);
  });
});

test('turning Wi-Fi off and on adds no traffic to the month', async () => {
  await withFakeCommands(async ({ set, stateFile }) => {
    for (const row of [netstatRow('en0', 58e9), netstatRow('en0*', 58e9), netstatRow('en0', 58e9 + 500)]) {
      await set('netstat', row);
      await recordNetworkSample({ stateFile });
    }
    const summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.monthTotal, 500);
    assert.equal(summary.dayTotal, 500);
  });
});

test('a state file from an older version keeps its days and restarts its totals', async () => {
  await withFakeCommands(async ({ set, stateFile }) => {
    const { month, day } = emptyState();
    const history = { [`${month}-01`]: 7e9, [day]: 3e9 };
    await fs.writeFile(stateFile, JSON.stringify({
      month, day, lastTotal: 1000, monthTotal: 124e9, dayTotal: 3e9, apps: { Safari: 2e9 }, lastApps: { Safari: 5 }, history,
    }));
    let summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.monthTotal, 0, 'the old total is not shown while the first sample is pending');
    assert.deepEqual(summary.history, history);

    const before = Date.now();
    await set('netstat', netstatRow('en0', 58e9));
    await recordNetworkSample({ stateFile });

    summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.monthTotal, 0, 'the old total may hold traffic counted twice, so it is not carried over');
    assert.equal(summary.dayTotal, 0);
    assert.deepEqual(summary.apps, []);
    assert.deepEqual(summary.history, history, 'the stored days stay');
    assert.ok(summary.countedSince >= before, 'the summary says when counting restarted');

    const { countedSince } = summary;
    await set('netstat', netstatRow('en0', 58e9 + 700));
    await recordNetworkSample({ stateFile });
    summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.monthTotal, 700);
    assert.equal(summary.countedSince, countedSince, 'the restart happens once');
  });
});

test('the summary splits the month into traffic traced to apps and the rest', async () => {
  await withFakeCommands(async ({ stateFile }) => {
    const write = (extra) => fs.writeFile(stateFile, JSON.stringify({ ...emptyState(), ...extra }));
    await write({ monthTotal: 1000, apps: { Safari: 300, Mail: 100 } });
    let summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.tracedTotal, 400);
    assert.equal(summary.untracedTotal, 600);

    await write({ monthTotal: 100, apps: { Safari: 300 } });
    summary = await networkUsageSummary({ stateFile });
    assert.equal(summary.untracedTotal, 0, 'never negative');
  });
});

test('the summary does not present an earlier day or month as the current one', async () => {
  await withFakeCommands(async ({ stateFile }) => {
    const state = {
      ...emptyState(), month: '2026-01', day: '2026-01-30', monthTotal: 900, dayTotal: 50, apps: { Safari: 40 }, history: { '2026-01-30': 50 },
    };
    await fs.writeFile(stateFile, JSON.stringify(state));

    const nextDay = await networkUsageSummary({ stateFile, now: new Date(2026, 0, 31, 0, 1) });
    assert.equal(nextDay.dayTotal, 0, 'nothing is known about today yet');
    assert.equal(nextDay.monthTotal, 900);

    const nextMonth = await networkUsageSummary({ stateFile, now: new Date(2026, 1, 1, 0, 1) });
    assert.equal(nextMonth.month, '2026-02');
    assert.equal(nextMonth.monthTotal, 0);
    assert.equal(nextMonth.dayTotal, 0);
    assert.deepEqual(nextMonth.apps, []);
    assert.deepEqual(nextMonth.history, { '2026-01-30': 50 });
  });
});

test('perAppUsage skips name lookups and loopback traffic', async () => {
  let args = [];
  await perAppUsage({
    bypassCache: true,
    execFileFn: async (cmd, given) => {
      if (cmd === 'nettop') args = given;
      return { stdout: '' };
    },
  });
  assert.ok(args.includes('-n'), 'looking up every address can take 30 s, past the time limit');
  assert.equal(args[args.indexOf('-t') + 1], 'external', 'app-to-app traffic on this Mac is not network use');
});

test('recordNetworkSample preserves prior usage if its state write is interrupted', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-network-state-'));
  const bin = path.join(home, 'bin');
  const stateFile = path.join(home, 'network-usage.json');
  const originalPath = process.env.PATH;
  const originalWriteFile = fs.writeFile;
  const prior = {
    ...emptyState(),
    lastInterfaces: { en0: 100 },
    monthTotal: 10,
    dayTotal: 10,
    lastApps: { Safari: 50 },
    apps: { Safari: 10 },
  };

  try {
    await fs.mkdir(bin);
    await fs.writeFile(stateFile, JSON.stringify(prior));
    for (const [command, output] of [
      [
        'netstat',
        `cat <<'EOF'\nName Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#1> 00:11:22:33:44:55 1 0 200 1 0 100 0\nEOF`,
      ],
      ['nettop', `cat <<'EOF'\n,bytes_in,bytes_out,\nSafari.123,200,100,\nEOF`],
      ['ps', `cat <<'EOF'\n123 /Applications/Safari.app/Contents/MacOS/Safari\nEOF`],
    ]) {
      const commandPath = path.join(bin, command);
      await fs.writeFile(commandPath, `#!/bin/sh\n${output}\n`);
      await fs.chmod(commandPath, 0o755);
    }
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;
    fs.writeFile = async (file, ...args) => {
      if (file === stateFile || path.basename(file).startsWith('.network-usage.json.tmp-')) {
        await originalWriteFile(file, '{partial', 'utf8');
        throw new Error('simulated interrupted write');
      }
      return originalWriteFile(file, ...args);
    };

    await assert.rejects(
      () => recordNetworkSample({ stateFile }),
      /simulated interrupted write/
    );
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), prior);
    const tempFiles = (await fs.readdir(home)).filter((name) => name.startsWith('.network-usage.json.tmp-'));
    assert.deepEqual(tempFiles, [], 'failed writes remove their temporary file');
  } finally {
    fs.writeFile = originalWriteFile;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('speedTest reports failure instead of a fake near-zero measurement', async () => {
  const origFetch = globalThis.fetch;
  try {
    // Every stream refused (captive portal, rate limit): ok:false with the reason, and a
    // report that says the test failed rather than inventing a speed.
    globalThis.fetch = async () => new Response('blocked', { status: 503 });
    const refused = await speedTest({ seconds: 0.2, streams: 2 });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /HTTP 503/);
    const refusedReport = await speedTestReport({ seconds: 0.2 });
    assert.match(refusedReport, /^Speed test failed:/);

    // Network-level failure (no response at all): still a clean failure.
    globalThis.fetch = async () => {
      throw new Error('getaddrinfo ENOTFOUND speed.cloudflare.com');
    };
    const dead = await speedTest({ seconds: 0.2 });
    assert.equal(dead.ok, false);
    assert.match(dead.error, /could not download/i);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('speedTest measures streams that deliver bytes and survives the window-edge abort', async () => {
  const origFetch = globalThis.fetch;
  try {
    // Stream that feeds a bounded burst and then goes quiet — like a real download whose
    // window ends before the file does. The abort listener rejects pending reads exactly
    // the way undici ties a response body to the request signal.
    globalThis.fetch = async (url, options = {}) => {
      let ctrl = null;
      let enqueued = 0;
      const stream = new ReadableStream({
        start(controller) {
          ctrl = controller;
        },
        pull(controller) {
          if (enqueued++ < 40) controller.enqueue(new Uint8Array(16 * 1024));
        },
      });
      options?.signal?.addEventListener('abort', () => ctrl.error(new Error('aborted')), { once: true });
      return new Response(stream, { status: 200 });
    };
    const r = await speedTest({ seconds: 0.15, streams: 2 });
    assert.equal(r.ok, true);
    assert.ok(r.megabytes > 0, 'bytes streamed inside the window must count');
    assert.ok(r.mbps > 0);
    const report = await speedTestReport({ seconds: 0.1 });
    assert.match(report, /^Internet speed: /);
  } finally {
    globalThis.fetch = origFetch;
  }
});
