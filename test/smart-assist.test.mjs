import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  suggestActions, buildSuggestions, filterDismissed, dismissSuggestion, loadDismissed,
  pickLighterModel, storageFreePercentFromMetrics,
} from '../backend/smart-assist.mjs';

test('storage signal uses the dashboard data volume and ignores non-finite percentages', () => {
  const metrics = {
    disks: [
      { mount: '/', usedPercent: 92 },
      { mount: '/System/Volumes/Data', usedPercent: 70 },
    ],
  };
  assert.equal(storageFreePercentFromMetrics(metrics), 30);
  assert.equal(storageFreePercentFromMetrics({ disks: [{ mount: '/', usedPercent: Number.NaN }] }), null);
  assert.equal(storageFreePercentFromMetrics({ disks: [] }), null);
});

test('storage pressure drives urgency', () => {
  const urgent = suggestActions({ storageFreePercent: 6 });
  assert.equal(urgent[0].id, 'free-space');
  assert.equal(urgent[0].tone, 'urgent');
  assert.ok(urgent[0].action);

  const warn = suggestActions({ storageFreePercent: 18 });
  assert.equal(warn[0].id, 'tidy-storage');
  assert.equal(warn[0].tone, 'warn');

  // Healthy storage produces no storage suggestion.
  const healthy = suggestActions({ storageFreePercent: 60 });
  assert.ok(!healthy.some((s) => s.id === 'free-space' || s.id === 'tidy-storage'));
});

test('cluttered Downloads invites an organise action', () => {
  const s = suggestActions({ downloadsCount: 24 });
  const org = s.find((x) => x.id === 'organize-downloads');
  assert.ok(org);
  assert.match(org.action, /Organize/i);
  // A tidy folder should not nag.
  assert.ok(!suggestActions({ downloadsCount: 3 }).some((x) => x.id === 'organize-downloads'));
});

test('inbox size picks digest vs glance', () => {
  const big = suggestActions({ emailCount: 12 }).find((x) => x.id === 'summarize-inbox');
  assert.ok(big);
  assert.equal(big.kind, 'action');

  const small = suggestActions({ emailCount: 3 }).find((x) => x.id === 'inbox-glance');
  assert.ok(small);
  assert.equal(small.kind, 'insight');

  assert.ok(!suggestActions({ emailCount: 0 }).some((x) => x.id === 'inbox-glance' || x.id === 'summarize-inbox'));
});

test('time of day frames the nudge', () => {
  assert.ok(suggestActions({ hourOfDay: 20 }).some((x) => x.id === 'wrap-up'));
  assert.ok(!suggestActions({ hourOfDay: 15 }).some((x) => x.id === 'wrap-up'));
  assert.deepEqual(suggestActions({ hourOfDay: 8 }), [], 'the briefing is already on the dashboard');
});

test('suggestions are prioritised and honour missing fields', () => {
  const mixed = suggestActions({ storageFreePercent: 8, emailCount: 10, hourOfDay: 8, downloadsCount: 30 });
  for (let i = 1; i < mixed.length; i += 1) {
    assert.ok(mixed[i - 1].priority >= mixed[i].priority, 'sorted by priority');
  }
  // No inputs → no invented suggestions.
  assert.equal(suggestActions({}).length, 0);
});

test('dismissed suggestions are filtered for a window then return', () => {
  const s = [{ id: 'a', priority: 1 }, { id: 'b', priority: 2 }];
  assert.equal(filterDismissed(s, { a: Date.now() }).length, 1);
  // Old dismissal expires.
  assert.equal(filterDismissed(s, { a: Date.now() - 8 * 24 * 60 * 60 * 1000 }).length, 2);
});

test('invalid and future dismissal timestamps do not hide suggestions', () => {
  const suggestions = [{ id: 'a' }, { id: 'b' }];
  assert.equal(filterDismissed(suggestions, { a: 'not-a-timestamp' }).length, 2);
  assert.equal(filterDismissed(suggestions, { a: Number.NaN }).length, 2);
  assert.equal(filterDismissed(suggestions, { a: Date.now() + 60_000 }).length, 2);
});

test('dismissals persist and buildSuggestions caps + filters', async () => {
  const root = path.join(os.tmpdir(), `lg-smart-${Date.now()}-${Math.random()}`);
  const paths = { root };
  await dismissSuggestion(paths, 'organize-downloads');
  const loaded = await loadDismissed(paths);
  assert.ok(loaded['organize-downloads']);

  const state = { downloadsCount: 30, emailCount: 12, hourOfDay: 8, storageFreePercent: 8 };
  const built = buildSuggestions(state, loaded, { limit: 4 });
  assert.ok(built.length <= 4);
  assert.ok(!built.some((s) => s.id === 'organize-downloads'), 'dismissed stays hidden');
  await fs.rm(paths.root, { recursive: true, force: true });
});

test('a single data-hungry app is called out by name', () => {
  const GB = 1024 ** 3;
  const heavy = suggestActions({ topApp: { name: 'Arc', total: 12.4 * GB } });
  const hog = heavy.find((s) => s.id === 'data-hog');
  assert.ok(hog, 'heavy per-app usage produces a data-hog suggestion');
  assert.equal(hog.tone, 'warn');
  assert.match(hog.title, /Arc/);
  assert.match(hog.title, /12 GB/);
  assert.ok(hog.action);

  // Below the threshold the generic monthly insight can stand alone.
  assert.ok(!suggestActions({ topApp: { name: 'Arc', total: 2 * GB } }).some((s) => s.id === 'data-hog'));
  assert.ok(!suggestActions({}).some((s) => s.id === 'data-hog'));
});

test('suggests freeing RAM under memory pressure', () => {
  const urgent = suggestActions({ memoryUsedPercent: 92, swapUsedGB: 3 }).find((s) => s.id === 'free-ram');
  assert.ok(urgent);
  assert.equal(urgent.tone, 'urgent');
  assert.match(urgent.detail, /3\.0 GB is spilling/);
  assert.ok(urgent.action);

  const warn = suggestActions({ memoryUsedPercent: 84, swapUsedGB: 2 }).find((s) => s.id === 'free-ram');
  assert.equal(warn?.tone, 'warn');

  // Heavy swap alone counts as pressure even when used% reads just under 80.
  const swapOnly = suggestActions({ memoryUsedPercent: 79, swapUsedGB: 8 }).find((s) => s.id === 'free-ram');
  assert.ok(swapOnly, 'heavy swap surfaces pressure even below 80% used');
  assert.equal(swapOnly.tone, 'warn');
  assert.match(swapOnly.title, /Recent memory crunch/, 'framed around the swap, not the recovered used%');

  // Quiet when there is no pressure, or high usage without real swapping.
  assert.ok(!suggestActions({ memoryUsedPercent: 50, swapUsedGB: 0 }).some((s) => s.id === 'free-ram'));
  assert.ok(!suggestActions({ memoryUsedPercent: 84, swapUsedGB: 0.2 }).some((s) => s.id === 'free-ram'));
  assert.ok(!suggestActions({}).some((s) => s.id === 'free-ram'));
});


const GB = 1024 ** 3;
const installed = [
  { name: 'qwen3.5:9b', size: 7.6 * GB, family: 'qwen35' },
  { name: 'qwen3.5:4b', size: 4 * GB, family: 'qwen35' },
  { name: 'gemma3:1b', size: 1.1 * GB, family: 'gemma3' },
];

test('the largest installed model that is clearly smaller is offered', () => {
  assert.deepEqual(pickLighterModel(installed, 'qwen3.5:9b'), {
    current: 'qwen3.5:9b', currentGB: 7.6, name: 'qwen3.5:4b', gb: 4,
  });
  assert.equal(pickLighterModel(installed, 'gemma3:1b'), null, 'nothing is smaller');
  assert.equal(pickLighterModel(installed.slice(0, 1), 'qwen3.5:9b'), null, 'only one model installed');
  assert.equal(pickLighterModel(installed, 'not-installed:7b'), null);
  assert.equal(pickLighterModel([installed[0], { name: 'similar:8b', size: 6.9 * GB }], 'qwen3.5:9b'), null, 'too similar to help');
});

test('embedding and cloud entries are never offered as a chat model', () => {
  const others = [
    { name: 'bge-m3:latest', size: 1.2 * GB, family: 'bert' },
    { name: 'qwen3-embedding:4b', size: 2.5 * GB, family: 'qwen3' },
    { name: 'gpt-oss:120b-cloud', size: 384, family: 'gptoss' },
  ];
  assert.equal(pickLighterModel([installed[0], ...others], 'qwen3.5:9b'), null);
});

test('a smaller model is suggested only while memory is tight', () => {
  const lighterModel = pickLighterModel(installed, 'qwen3.5:9b');
  const find = (state) => suggestActions({ lighterModel, ...state }).find((s) => s.id === 'lighter-model');
  const offer = find({ memoryUsedPercent: 93, swapUsedGB: 0 });
  assert.deepEqual(offer.applyConfig, { model: 'qwen3.5:4b' });
  assert.match(offer.detail, /7\.6 GB/);
  assert.match(offer.detail, /4\.0 GB/);
  assert.match(offer.detail, /switch back/i);
  assert.equal(find({ memoryUsedPercent: 55, swapUsedGB: 0.2 }), undefined);
  assert.equal(find({ memoryUsedPercent: 93, lighterModel: null }), undefined);
});

test('Low Power Mode is named as a reason for slow local answers', () => {
  const find = (state) => suggestActions(state).find((s) => s.id === 'low-power');
  assert.match(find({ lowPowerMode: true }).title, /Low Power Mode/);
  assert.equal(find({ lowPowerMode: false }), undefined);
  assert.equal(find({}), undefined);
});
