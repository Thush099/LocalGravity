import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  copyToClipboardTool,
  pasteFromClipboardTool,
  openAppTool,
  runShortcutTool,
  setReminderTool,
  showNotificationTool,
  setAppForeground,
  isAppForeground,
  buildReminderInvocation,
  appendBoundedOutput,
  reminderShouldSchedule,
  restoreReminders,
} from '../backend/tools/macos-tool.mjs';
import { evaluateToolSafety } from '../backend/tools/registry.mjs';

test('show_notification is suppressed while the app is in the foreground', async () => {
  setAppForeground(true);
  assert.equal(isAppForeground(), true);
  const suppressed = await showNotificationTool({ message: 'in-app banner would be redundant' });
  assert.equal(suppressed.ok, true);
  assert.match(suppressed.output, /suppressed/i);
  // Reset so later tests that exercise real notification behaviour aren't affected.
  setAppForeground(false);
  assert.equal(isAppForeground(), false);
});

test('clipboard tools round-trip text through pbcopy/pbpaste', async () => {
  const marker = `localgravity-clip-${Date.now()}-${Math.random()}`;
  const copy = await copyToClipboardTool({ text: marker });
  assert.equal(copy.ok, true);

  const paste = await pasteFromClipboardTool();
  assert.equal(paste.ok, true);
  assert.equal(paste.clipboard, marker);
});

test('clipboard and notification tools validate empty input', async () => {
  assert.equal((await copyToClipboardTool({ text: '' })).ok, false);
  assert.equal((await showNotificationTool({ message: '   ' })).ok, false);
  assert.equal((await openAppTool({ name: '' })).ok, false);
  assert.equal((await runShortcutTool({ name: '' })).ok, false);
});

test('set_reminder rejects invalid delays', async () => {
  const bad = await setReminderTool({ seconds: -5, message: 'x' });
  assert.equal(bad.ok, false);
});

test('subprocess output capture is bounded per stream', () => {
  const existing = 'x'.repeat(60 * 1024);
  const next = appendBoundedOutput(existing, 'y'.repeat(20 * 1024));

  assert.equal(next.length, 64 * 1024);
  assert.ok(next.startsWith(existing));
  assert.equal(appendBoundedOutput(next, 'ignored').length, 64 * 1024);
});

test('reminder text reaches the notification untouched and is never run by the shell', async (t) => {
  const { dir, notifier, shown } = await reminderHome(t);
  const attack = `hello $(touch ${dir}/pwned) \`touch ${dir}/pwned\`; echo "$HOME"`;
  const { bin, args } = buildReminderInvocation({ dueAt: Date.now(), script: attack, file: path.join(dir, 'none.json'), notifier });
  await promisify(execFile)(bin, args);
  assert.deepEqual(await shown(), [attack]);
  await assert.rejects(fs.access(path.join(dir, 'pwned')));
});

/** A throwaway home, and a stand-in for osascript that writes down what it was asked to show. */
async function reminderHome(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-remind-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const notifier = path.join(dir, 'notifier');
  await fs.writeFile(notifier, '#!/bin/sh\nprintf \'%s\\n\' "$2" >> "$(dirname "$0")/shown.txt"\n', { mode: 0o755 });
  const paths = { root: path.join(dir, 'a home') };
  const folder = path.join(paths.root, 'reminders');
  const home = {
    dir,
    notifier,
    paths,
    options: { paths, notifier },
    saved: async () => (await fs.readdir(folder).catch(() => [])).filter((name) => name.endsWith('.json')),
    shown: async () => (await fs.readFile(path.join(dir, 'shown.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    save: async (name, content) => {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, `${name}.json`), typeof content === 'string' ? content : JSON.stringify(content));
    },
    settled: async (count) => {
      for (let i = 0; i < 100 && ((await home.shown()).length < count || (await home.saved()).length > 0); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return home.shown();
    },
  };
  return home;
}

test('a reminder is kept on disk until it has been shown', async (t) => {
  const home = await reminderHome(t);
  const result = await setReminderTool({ seconds: 1, message: 'Call "Ana"' }, home.options);
  assert.equal(result.ok, true);
  assert.equal((await home.saved()).length, 1);
  assert.deepEqual(await home.settled(1), ['display notification "Call \\"Ana\\"" with title "LocalGravity Reminder"']);
  assert.deepEqual(await home.saved(), []);
});

test('after a restart, a lost reminder is started again and a missed one is shown', async (t) => {
  const home = await reminderHome(t);
  await home.save('soon', { dueAt: new Date(Date.now() + 1000).toISOString(), message: 'Take the bread out' });
  await home.save('missed', { dueAt: new Date(Date.now() - 3 * 3600_000).toISOString(), message: 'Call the bank' });
  await home.save('damaged', '{"dueAt":');
  assert.equal(await restoreReminders(home.options), 2);
  await fs.rm(path.join(home.paths.root, 'reminders', 'damaged.json'));
  const shown = await home.settled(2);
  assert.match(shown[0], /Call the bank \(due .+\)" with title "Missed reminder"/);
  assert.match(shown[1], /"Take the bread out" with title "LocalGravity Reminder"/);
  assert.equal(shown.length, 2);
});

test('a reminder whose timer is still running is not started twice', async (t) => {
  const home = await reminderHome(t);
  await setReminderTool({ seconds: 2, message: 'Only once' }, home.options);
  assert.equal(await restoreReminders(home.options), 0);
  await home.settled(1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await home.shown()).length, 1);
});

test('harmless macOS actions are allowed interactively but gated in headless audit mode', () => {
  const interactive = { safetyMode: 'ask', isHeadless: false, allowAutoRun: false };
  for (const name of ['copy_to_clipboard', 'show_notification', 'open_app', 'set_reminder']) {
    assert.equal(evaluateToolSafety({ name, args: {} }, interactive).decision, 'allow', `${name} allowed interactively`);
  }
  assert.equal(evaluateToolSafety({ name: 'paste_from_clipboard', args: {} }, interactive).decision, 'allow');

  const headlessAudit = { safetyMode: 'ask', isHeadless: true, allowAutoRun: false };
  for (const name of ['copy_to_clipboard', 'show_notification', 'open_app', 'set_reminder']) {
    assert.equal(evaluateToolSafety({ name, args: {} }, headlessAudit).decision, 'block', `${name} blocked headless`);
  }
  // Reading the clipboard is read-only and always fine
  assert.equal(evaluateToolSafety({ name: 'paste_from_clipboard', args: {} }, headlessAudit).decision, 'allow');
});

test('run_shortcut is gated as a mutating action', () => {
  const ask = { safetyMode: 'ask', isHeadless: false, allowAutoRun: false };
  assert.equal(evaluateToolSafety({ name: 'run_shortcut', args: { name: 'Do Thing' } }, ask).decision, 'ask');

  const auto = { safetyMode: 'auto', isHeadless: false, allowAutoRun: true };
  assert.equal(evaluateToolSafety({ name: 'run_shortcut', args: { name: 'Do Thing' } }, auto).decision, 'allow');

  const headlessAudit = { safetyMode: 'ask', isHeadless: true, allowAutoRun: false };
  assert.equal(evaluateToolSafety({ name: 'run_shortcut', args: { name: 'Do Thing' } }, headlessAudit).decision, 'block');
});
test('the same reminder is not scheduled twice, and pending ones are capped', () => {
  const registry = new Map();
  const now = Date.now();
  assert.equal(reminderShouldSchedule('300|stretch', now, registry), true);
  registry.set('300|stretch', now);
  assert.equal(reminderShouldSchedule('300|stretch', now + 60_000, registry), false);
  assert.equal(reminderShouldSchedule('300|stretch', now + 11 * 60_000, registry), true);
  for (let i = 0; i < 5; i += 1) registry.set(`${i}|x`, now);
  assert.equal(reminderShouldSchedule('new|x', now, registry), false);
});

test('the notification kill switch prevents real reminders and alerts', async () => {
  process.env.LOCALGRAVITY_DISABLE_NOTIFICATIONS = '1';
  const reminder = await setReminderTool({ seconds: 60, message: 'should not fire' });
  assert.equal(reminder.ok, true);
  assert.match(reminder.output, /disabled/);
  const alert = await showNotificationTool({ message: 'should not fire' });
  assert.equal(await restoreReminders(), 0);
  delete process.env.LOCALGRAVITY_DISABLE_NOTIFICATIONS;
  assert.equal(alert.ok, true);
  assert.match(alert.output, /disabled/);
});