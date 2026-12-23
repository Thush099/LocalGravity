import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  formatDuration,
  friendlyAppName,
  formatGb,
  renderMemoryDonut,
  renderMultiSeriesChart,
  renderNetworkDonut,
  renderNetworkHistoryChart,
  renderSparkline,
  renderWeeklyScheduleChart,
  summarizeTelemetrySeries,
  TELEMETRY_SERIES,
} from '../ui/lib/charts.js';

const styles = fs.readFileSync(new URL('../ui/styles.css', import.meta.url), 'utf8');

test('renderSparkline handles empty, single, multi-point, and out-of-range inputs safely', () => {
  const emptySvg = renderSparkline([], { label: 'CPU' });
  assert.match(emptySvg, /<svg/);
  assert.doesNotMatch(emptySvg, /NaN/);

  const singleSvg = renderSparkline([42], { label: 'CPU' });
  assert.match(singleSvg, /<circle/);
  assert.doesNotMatch(singleSvg, /NaN/);

  const multiSvg = renderSparkline([-10, 25, 68, 120], { label: 'Memory', color: '#34d399' });
  assert.match(multiSvg, /linearGradient id="lg-spark-memory"/);
  assert.match(multiSvg, /<path d="M/);
  assert.doesNotMatch(multiSvg, /NaN|Infinity/);
});

test('renderMultiSeriesChart and summarizeTelemetrySeries plot CPU/Mem/GPU and support filtering', () => {
  const empty = renderMultiSeriesChart([]);
  assert.match(empty.svg, /Waiting for first system sample/);
  assert.equal(empty.stats.samples, 0);

  const history = [
    { t: '2026-11-19T14:00:00Z', cpu: 20, mem: 60, gpu: 10 },
    { t: '2026-11-19T14:00:04Z', cpu: 50, mem: 64, gpu: 40 },
    { t: '2026-11-19T14:00:08Z', cpu: 35, mem: 62, gpu: 25 },
  ];
  const allChart = renderMultiSeriesChart(history, { activeSeries: 'all' });
  assert.equal(allChart.stats.cpu.peak, 50);
  assert.equal(allChart.stats.cpu.current, 35);
  assert.equal(allChart.stats.mem.avg, 62);
  assert.match(allChart.svg, /lg-tel-cpu/);
  assert.match(allChart.svg, /lg-tel-mem/);
  assert.match(allChart.svg, /lg-tel-gpu/);
  assert.doesNotMatch(allChart.svg, /NaN/);

  const cpuOnly = renderMultiSeriesChart(history, { activeSeries: 'cpu' });
  assert.match(cpuOnly.svg, /lg-tel-cpu/);
  assert.doesNotMatch(cpuOnly.svg, /lg-tel-mem/);
});

test('a metric has one color on the System Monitor: tile, chart line and legend', () => {
  const { svg } = renderMultiSeriesChart([
    { t: 1, cpu: 10, mem: 50, gpu: 5 },
    { t: 2, cpu: 20, mem: 60, gpu: 8 },
  ]);
  for (const { key, color } of TELEMETRY_SERIES) {
    assert.ok(styles.includes(`.stat-tile[data-metric="${key}"] { --tile: ${color}; }`), `${key} tile`);
    assert.ok(svg.includes(`stroke="${color}"`), `${key} line`);
  }
  assert.doesNotMatch(svg, /#[0-9a-f]{6}/i, 'a fixed color would not follow the theme');
});

test('renderMultiSeriesChart draws at the size it is given, so the plot fills its card', () => {
  assert.match(renderMultiSeriesChart([], { width: 916, height: 205 }).svg, /viewBox="0 0 916 205"/);
  // A hidden view reports no width; the default keeps the chart drawable.
  assert.match(renderMultiSeriesChart([], { width: 0 }).svg, /viewBox="0 0 820 /);
});

test('charts drawn for a given width keep their labels at the size the stylesheet sets', () => {
  const week = renderWeeklyScheduleChart([], 1, new Date(2026, 10, 19), { width: 540 });
  assert.match(week.svg, /viewBox="0 0 540 132"/);
  const month = renderNetworkHistoryChart({ '2026-11-02': 10 }, { month: '2026-11', width: 355, height: 80 });
  assert.match(month, /viewBox="0 0 355 80"/);
  // The first and last day sit at the edges, so their labels must open inwards.
  assert.match(month, /<text x="0\.0"[^>]*text-anchor="start"[^>]*>1</);
  assert.match(month, /<text x="355\.0"[^>]*text-anchor="end"[^>]*>30</);
});

test('renderMemoryDonut computes segments, swap bar, Ollama VRAM highlight, and tolerates zeros', () => {
  const zero = renderMemoryDonut({});
  assert.match(zero.svg, /0%/);
  assert.doesNotMatch(zero.svg, /NaN/);

  const gb = 1024 ** 3;
  const full = renderMemoryDonut(
    {
      totalBytes: 16 * gb,
      activeBytes: 6 * gb,
      wiredBytes: 3 * gb,
      compressedBytes: 1.5 * gb,
      swap: { usedBytes: 1.2 * gb, totalBytes: 4 * gb, usedPercent: 30 },
    },
    4.1 * gb
  );
  assert.equal(full.usedPct, 66);
  assert.match(full.svg, /10\.5 GB/);
  assert.match(full.legendHtml, /Active App/);
  assert.match(full.legendHtml, /Ollama Model GPU/);
  assert.match(full.legendHtml, /4\.1 GB/);
  assert.match(full.legendHtml, /SSD Swap/);
});

test('renderWeeklyScheduleChart calculates weekday focus totals and highlights busiest day', () => {
  const entries = [
    { id: '1', title: 'Coding', time: '09:30', days: [1, 2, 3, 4, 5], durationMin: 90, enabled: true },
    { id: '2', title: 'Review', time: '14:00', days: [4], durationMin: 60, enabled: true },
    { id: '3', title: 'Paused', time: '18:00', days: [6], durationMin: 120, enabled: false },
    { id: '4', title: 'One-off Release', time: '16:30', date: '2026-11-20', durationMin: 60, enabled: true },
  ];
  const chart = renderWeeklyScheduleChart(entries, 4, new Date('2026-11-19T12:00:00'));
  // 5*90 + 60 + 60 (Friday Nov 20 in same Mon-Sun week) = 570 min = 9.5 hours
  assert.equal(chart.totalHours, 9.5);
  assert.equal(chart.busiestDayLabel, 'Thursday');
  assert.match(chart.svg, /Thu/);
  assert.match(chart.svg, /2\.5h/);
  assert.doesNotMatch(chart.svg, /NaN/);

  const emptyChart = renderWeeklyScheduleChart([], 1);
  assert.equal(emptyChart.totalHours, 0);
  assert.equal(emptyChart.busiestDayLabel, 'None');
});

test('friendlyAppName shortens raw process names to readable app labels', () => {
  assert.equal(friendlyAppName('Google Chrome Helper (Aperitif)'), 'Google Chrome');
  assert.equal(friendlyAppName('DeepAI Code Helper'), 'DeepAI Code');
  assert.equal(friendlyAppName('Antigravity Helper'), 'Antigravity');
  assert.equal(friendlyAppName('com.apple.WebKit.Networking'), 'WebKit');
  assert.equal(friendlyAppName('com.apple.Safari'), 'Safari');
  assert.equal(friendlyAppName('language_server'), 'Language Server');
  // conservative: no clear shortening -> unchanged
  assert.equal(friendlyAppName('mDNSResponder'), 'mDNSResponder');
  assert.equal(friendlyAppName('Other'), 'Other');
  assert.equal(friendlyAppName(''), 'Unknown');
});

test('network legend shows the short name but keeps the full name in the tooltip', () => {
  const { legendHtml } = renderNetworkDonut(
    [
      { name: 'Google Chrome Helper (Aperitif)', total: 500 },
      { name: 'com.apple.WebKit.Networking', total: 300 },
    ],
    { size: 132 }
  );
  assert.match(legendHtml, /Google Chrome<\/span>/); // short label rendered
  assert.match(legendHtml, /WebKit<\/span>/);
  assert.match(legendHtml, /title="Google Chrome Helper \(Aperitif\)"/); // full name kept as tooltip
  assert.match(legendHtml, /title="com\.apple\.WebKit\.Networking"/);
  // the visible label span is exactly the short form (raw name only lives in the tooltip)
  assert.match(legendHtml, /<span class="donut-legend-label">Google Chrome<\/span>/);
  assert.match(legendHtml, /<span class="donut-legend-label">WebKit<\/span>/);
});

test('formatGb renders accurate units across the scale', () => {
  assert.equal(formatGb(0), '0 B');
  assert.equal(formatGb(512), '512 B');
  assert.equal(formatGb(2048), '2 KB');
  assert.equal(formatGb(5 * 1024 ** 2), '5 MB');
  assert.equal(formatGb(4.1 * 1024 ** 3), '4.1 GB');
});

test('formatDuration renders compact human-readable durations across the scale', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(60), '1m 0s');
  assert.equal(formatDuration(90), '1m 30s');
  assert.equal(formatDuration(3600), '1h 0m');
  assert.equal(formatDuration(3661), '1h 1m');
  assert.equal(formatDuration(86400), '1d 0h');
  assert.equal(formatDuration(90061), '1d 1h');
  assert.equal(formatDuration(-5), '0s');
  assert.equal(formatDuration(NaN), '0s');
});

test('the total and its caption fit inside the ring', () => {
  for (const [bytes, centerLabel] of [[128.45 * 1024 ** 3, 'traced to apps'], [2.9 * 1024 ** 3, 'traced to apps'], [3 * 1024 ** 2, 'this month']]) {
    const size = 132;
    const { svg } = renderNetworkDonut([{ name: 'Safari', total: bytes }], { size, centerLabel });
    const ring = Number(/ r="([\d.]+)"/.exec(svg)[1]) - Number(/stroke-width="([\d.]+)"/.exec(svg)[1]) / 2;
    const texts = [...svg.matchAll(/<text[^>]*style="font-size:([\d.]+)px"[^>]*>([^<]+)</g)];
    assert.equal(texts.map(([, , text]) => text).slice(1).join(' '), centerLabel);
    for (const [html, fontSize, text] of texts) {
      const width = text.length * Number(fontSize) * 0.6; // monospaced digits
      // The outer corners are what reach the ring: the top ones above the centre, else the baseline.
      const baseline = Number(/ y="([\d.]+)"/.exec(html)[1]) - size / 2;
      const edge = Math.max(Math.abs(baseline), Math.abs(baseline - Number(fontSize) * 0.72));
      const reach = Math.hypot(width / 2, edge);
      assert.ok(reach <= ring - 1, `"${text}" reaches ${reach.toFixed(0)}px from the centre of a ${ring.toFixed(0)}px hole`);
      assert.ok(Number(fontSize) >= 11, `"${text}" would be too small to read`);
    }
  }
});

test('the network legend names four apps and folds the rest into Other', () => {
  const apps = [40, 25, 15, 10, 6, 4].map((total, i) => ({ name: `App ${i + 1}`, total }));
  const { segments } = renderNetworkDonut(apps, { size: 132 });
  assert.deepEqual(segments.map((s) => s.label), ['App 1', 'App 2', 'App 3', 'App 4', 'Other']);
  assert.equal(segments.at(-1).bytes, 10, 'the folded apps still count');
});

test('no chart is drawn for a month without recorded traffic', () => {
  assert.equal(renderNetworkHistoryChart({}, { month: '2026-12' }), '');
  assert.equal(renderNetworkHistoryChart({ '2026-11-30': 500 }, { month: '2026-12' }), '');
  assert.match(renderNetworkHistoryChart({ '2026-12-03': 500 }, { month: '2026-12' }), /<rect/);
});

test('the ring counts traffic from apps too small to be listed', () => {
  const { total, segments } = renderNetworkDonut([{ name: 'Safari', total: 600 }, { name: 'Mail', total: 200 }], { totalBytes: 1000 });
  assert.equal(total, 1000);
  assert.deepEqual(segments.map((s) => [s.label, s.bytes]), [['Safari', 600], ['Mail', 200], ['Other', 200]]);
  assert.equal(renderNetworkDonut([{ name: 'Safari', total: 600 }], { totalBytes: 100 }).total, 600, 'never less than what is listed');
});
