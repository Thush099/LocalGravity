import test from 'node:test';
import assert from 'node:assert/strict';
import { describeRuntimeState, getLivePhase } from '../ui/lib/live-status.js';

test('live status distinguishes model warm-up from inference', () => {
  const item = { thinking: [], tools: [], content: '' };

  assert.equal(getLivePhase(item, 'qwen3.5:9b', true), 'Warming up model');
  assert.equal(getLivePhase(item, 'qwen3.5:9b', false), 'Running qwen3.5:9b');
});

test('live status keeps thinking, approvals, tools, and streaming labels', () => {
  assert.equal(getLivePhase({ thinking: ['reasoning'], tools: [], content: '' }, 'model', true), 'Deep thinking');
  assert.equal(getLivePhase({ thinking: [], tools: [{ status: 'wait' }], content: '' }, 'model', true), 'Waiting for your approval');
  assert.equal(getLivePhase({ thinking: [], tools: [{ status: 'running' }], content: '' }, 'model', true), 'Running tools');
  assert.equal(getLivePhase({ thinking: [], tools: [], content: 'hello' }, 'model', true), 'Streaming reply');
});

test('a stalled stream says so in the phase instead of looking merely slow', () => {
  const stalled = (item, warming = false) => getLivePhase(item, 'qwen3.5:9b', warming, true);
  assert.equal(stalled({ thinking: [], tools: [], content: '' }), 'Running qwen3.5:9b · no response, waiting');
  assert.equal(stalled({ thinking: [], tools: [], content: '' }, true), 'Warming up model · no response, waiting');
  assert.equal(stalled({ thinking: ['x'], tools: [], content: '' }), 'Deep thinking · no response, waiting');
  assert.equal(stalled({ thinking: [], tools: [], content: 'partial' }), 'Streaming reply · no response, waiting');
  assert.equal(
    stalled({ thinking: [], tools: [{ status: 'wait' }], content: '' }),
    'Waiting for your approval',
    'an approval prompt is already the user\'s move; do not call it a stall'
  );
});

test('describeRuntimeState unifies source and daemon state for both indicators', () => {
  // Local, model loaded into GPU → 'loaded'
  const loaded = describeRuntimeState(
    { provider: 'ollama', model: 'qwen3.5:9b' },
    {},
    { system: { tools: { ollama: true } }, ollama: { running: true, runningModels: [{ name: 'qwen3.5:9b' }] } }
  );
  assert.equal(loaded.isLocal, true);
  assert.equal(loaded.daemon, 'loaded');
  assert.equal(loaded.mode, 'Fast Mode');

  // Local, daemon up but model not loaded → 'idle'
  const idle = describeRuntimeState(
    { provider: 'ollama', model: 'qwen3.5:9b' },
    {},
    { system: { tools: { ollama: true } }, ollama: { running: true, runningModels: [] } }
  );
  assert.equal(idle.daemon, 'idle');

  // Local, daemon stopped → 'stopped'
  const stopped = describeRuntimeState(
    { provider: 'ollama', model: 'qwen3.5:9b' },
    {},
    { system: { tools: { ollama: true } }, ollama: { running: false } }
  );
  assert.equal(stopped.daemon, 'stopped');

  // Ollama not installed → 'not-installed'
  const missing = describeRuntimeState(
    { provider: 'ollama', model: 'qwen3.5:9b' },
    {},
    { system: { tools: { ollama: false } }, ollama: { running: false } }
  );
  assert.equal(missing.daemon, 'not-installed');
});

test('describeRuntimeState reports cloud source with provider label and thinking mode', () => {
  const cloud = describeRuntimeState(
    { provider: 'openrouter', model: 'qwen/qwen3-235b', thinking: true },
    { openrouter: { label: 'OpenRouter Chat' } },
    { ollama: { running: false } }
  );
  assert.equal(cloud.isLocal, false);
  assert.equal(cloud.daemon, 'cloud');
  assert.equal(cloud.provLabel, 'OpenRouter');
  assert.equal(cloud.mode, 'Deep Think');
  assert.equal(cloud.model, 'qwen/qwen3-235b');
});

test('a running tool names the work instead of saying "Running tools"', () => {
  const phase = (tools) => getLivePhase({ thinking: [], tools, content: '' }, 'model');
  assert.equal(phase([{ status: 'running', name: 'read_email' }]), 'Reading your email');
  assert.equal(phase([{ status: 'running', name: 'move_file' }]), 'Moving files');
  assert.equal(phase([{ status: 'running', name: 'some_new_tool' }]), 'Running some new tool');
  assert.equal(
    phase([{ status: 'running', name: 'read_email' }, { status: 'running', name: 'move_file' }]),
    'Running 2 tools'
  );
  // A finished tool must not keep claiming the phase.
  assert.equal(phase([{ status: 'ok', name: 'read_email' }]), 'Running model');
});

test('describeRuntimeState derives Smart Think, Deep Think, and Fast Mode from thinkingMode', () => {
  const auto = describeRuntimeState({ provider: 'ollama', model: 'qwen3.5:9b', thinkingMode: 'auto' }, {}, {});
  assert.equal(auto.thinkingMode, 'auto');
  assert.equal(auto.mode, 'Smart Think');

  const on = describeRuntimeState({ provider: 'ollama', model: 'qwen3.5:9b', thinkingMode: 'on' }, {}, {});
  assert.equal(on.thinkingMode, 'on');
  assert.equal(on.mode, 'Deep Think');

  const off = describeRuntimeState({ provider: 'ollama', model: 'qwen3.5:9b', thinkingMode: 'off' }, {}, {});
  assert.equal(off.thinkingMode, 'off');
  assert.equal(off.mode, 'Fast Mode');

  const defaultMode = describeRuntimeState({ provider: 'ollama', model: 'qwen3.5:9b' }, {}, {});
  assert.equal(defaultMode.thinkingMode, 'off');
  assert.equal(defaultMode.mode, 'Fast Mode');
});

test('live status names delegation, verification, and swarm tools', () => {
  const phase = (name) => getLivePhase({ thinking: [], tools: [{ status: 'running', name }], content: '' }, 'model');
  assert.equal(phase('delegate_task'), 'Delegating sub-task');
  assert.equal(phase('verify_task'), 'Verifying in parallel');
  assert.equal(phase('swarm_tasks'), 'Running parallel agent swarm');
});
