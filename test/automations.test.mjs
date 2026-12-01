import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScheduleConfig } from '../backend/automations.mjs';

test('normalizeScheduleConfig carries allowAutoRun across trigger-time patches', () => {
  const existing = { allowAutoRun: true };
  const rescheduled = normalizeScheduleConfig({ enabled: true, frequency: 'daily', hour: 8 }, existing);
  assert.equal(rescheduled.allowAutoRun, true, 'PATCHing the time must not revoke auto-run');
  assert.equal(
    normalizeScheduleConfig({ enabled: true, allowAutoRun: false }, existing).allowAutoRun,
    false,
    'an explicit false still turns auto-run off'
  );
  assert.equal(normalizeScheduleConfig({ enabled: true }, null).allowAutoRun, false);
});

test('normalizeScheduleConfig floors times and clamps them into launchd-safe ranges', () => {
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 7.5, minute: 61 }).hour, 7);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 7.9, minute: 61 }).minute, 59);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: -4, minute: -1 }).hour, 0);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 'abc' }).hour, 9, 'a garbage hour falls back to the default trigger');
  assert.equal(normalizeScheduleConfig({ enabled: true }).hour, 9, 'missing hour keeps the 9am default');
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 0 }).hour, 0, 'midnight stays midnight');
});

test('normalizeScheduleConfig validates frequency and interval', () => {
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'weekly' }).frequency, 'daily');
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'hourly' }).frequency, 'hourly');
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'custom', intervalSeconds: '600' }).intervalSeconds, 600);
  assert.equal(
    normalizeScheduleConfig({ enabled: true, frequency: 'custom', intervalSeconds: 60 }).intervalSeconds,
    300,
    'sub-5-minute intervals clamp to the launchd floor the plist builder enforces'
  );
  assert.equal(normalizeScheduleConfig({ enabled: true, intervalSeconds: 'soon' }).intervalSeconds, undefined);
  assert.equal(normalizeScheduleConfig(null).enabled, false);
});
