// Chain-of-thought debugging tree for a completed agent turn.
//
// Pure model + HTML builders (no DOM access) so the tree logic is unit-testable and
// shared by the in-chat explorer and the Artifact Canvas explorer. A turn's raw
// telemetry (plan, thinking, tool calls, reply) becomes one expandable tree where
// every step keeps its status, timing, and a bounded excerpt of its data.

import { escapeHtml } from './markdown.js';

const EXCERPT_LIMIT = 240;

/** Keep the head of a long string and say how much was left behind — never a silent cut. */
export function excerpt(text, max = EXCERPT_LIMIT) {
  const raw = String(text ?? '');
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max)}… (${raw.length.toLocaleString('en-US')} chars total)`;
}

/** Short human label for a tool/step status badge. */
export function statusLabel(status) {
  switch (status) {
    case 'ok':
      return 'Done';
    case 'fail':
      return 'Failed';
    case 'wait':
      return 'Approval';
    case 'running':
      return 'Running';
    default:
      return '';
  }
}

/** One-line usage summary for a finished turn ("12.4s · 812 tok"), or '' when unknown. */
export function turnMeta(usage) {
  const parts = [];
  if (Number.isFinite(usage?.durationMs) && usage.durationMs >= 300) {
    parts.push(`${(usage.durationMs / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(usage?.completionTokens) && usage.completionTokens > 0) {
    parts.push(`${usage.completionTokens} tok`);
  }
  return parts.join(' · ');
}

const defaultToolLabel = (tool) => ({ label: tool.name || 'tool', subtitle: '' });

/**
 * Turn one display item (the chat view's model of a turn) into a debug tree.
 * `toolLabel` optionally maps a tool call to a friendlier { label, subtitle } pair
 * (the app passes its human tool names); the default keeps the raw tool name.
 */
export function buildDebugTree(item, { toolLabel = defaultToolLabel } = {}) {
  const children = [];

  const plan = Array.isArray(item?.plan) ? item.plan : [];
  if (plan.length > 0) {
    const done = plan.filter((s) => s.status === 'done').length;
    children.push({
      kind: 'phase',
      label: 'Plan',
      meta: `${done}/${plan.length} steps`,
      children: plan.map((s) => ({
        kind: 'step',
        label: s.text || '(unnamed step)',
        status: s.status === 'done' ? 'ok' : s.status === 'active' ? 'running' : '',
        children: [],
      })),
    });
  }

  const thinking = (Array.isArray(item?.thinking) ? item.thinking : []).join('').trim();
  if (thinking) {
    children.push({
      kind: 'phase',
      label: 'Reasoning',
      meta: `${thinking.length.toLocaleString('en-US')} chars`,
      detail: excerpt(thinking, 400),
      children: [],
    });
  }

  const tools = Array.isArray(item?.tools) ? item.tools : [];
  if (tools.length > 0) {
    children.push({
      kind: 'phase',
      label: 'Tool calls',
      meta: `${tools.length} executed`,
      children: tools.map((tool) => {
        const { label, subtitle } = toolLabel(tool);
        const toolChildren = [];
        const args = JSON.stringify(tool.arguments ?? {}, null, 2);
        toolChildren.push({ kind: 'detail', label: 'Arguments', detail: excerpt(args, 400), children: [] });
        const output = String(tool.output || '');
        if (output) {
          toolChildren.push({ kind: 'detail', label: 'Result', detail: excerpt(output, 400), children: [] });
        }
        const diff = String(tool.diff || '');
        if (diff) {
          toolChildren.push({
            kind: 'detail',
            label: 'Diff',
            meta: `${diff.split('\n').length} lines`,
            detail: excerpt(diff, 400),
            children: [],
          });
        }
        if (Array.isArray(tool.images) && tool.images.length > 0) {
          toolChildren.push({
            kind: 'detail',
            label: 'Media frames',
            meta: String(tool.images.length),
            children: [],
          });
        }
        if (tool.approval) {
          toolChildren.push({
            kind: 'detail',
            label: 'Approval requested',
            detail: excerpt(tool.approval.reason || '', 200),
            children: [],
          });
        }
        return {
          kind: 'tool',
          label,
          subtitle,
          status: tool.status || '',
          meta: Number.isFinite(tool.durationMs) && tool.durationMs > 0 ? `${(tool.durationMs / 1000).toFixed(1)}s` : '',
          detail: excerpt(output || args, 240),
          children: toolChildren,
        };
      }),
    });
  }

  const content = String(item?.content || '').trim();
  children.push({
    kind: 'phase',
    label: 'Answer',
    meta: turnMeta(item?.usage),
    detail: excerpt(content, 400),
    status: item?.isError ? 'fail' : '',
    children: [],
  });

  return {
    kind: 'turn',
    label: 'Agent turn',
    meta: turnMeta(item?.usage),
    children,
  };
}

/** Total node count of a tree — handy for tests and the canvas header. */
export function countDebugTreeNodes(node) {
  if (!node) return 0;
  return 1 + (node.children || []).reduce((sum, child) => sum + countDebugTreeNodes(child), 0);
}

function detailHtml(node) {
  return node.detail ? `<div class="debug-node-detail">${escapeHtml(node.detail)}</div>` : '';
}

function statusHtml(node) {
  const label = statusLabel(node.status);
  return label ? `<span class="debug-status ${escapeHtml(node.status)}">${escapeHtml(label)}</span>` : '';
}

function nodeSummaryHtml(node) {
  const subtitle = node.subtitle ? `<span class="debug-node-subtitle">${escapeHtml(node.subtitle)}</span>` : '';
  const meta = node.meta ? `<span class="debug-node-meta">${escapeHtml(node.meta)}</span>` : '';
  return `<summary><span class="debug-node-label">${escapeHtml(node.label)}</span>${subtitle}${meta}${statusHtml(node)}</summary>`;
}

/**
 * Render one tree node as nested `<details>` lists. Branches are open by default so
 * the explorer answers at a glance; the browser's disclosure triangle folds them.
 */
export function debugTreeHtml(node) {
  if (!node) return '';
  const inner = `${detailHtml(node)}${
    (node.children || []).length > 0
      ? `<ul class="debug-tree">${node.children.map((child) => debugTreeHtml(child)).join('')}</ul>`
      : ''
  }`;
  const isLeaf = (node.children || []).length === 0 && !node.detail;
  if (isLeaf) {
    return `<li class="debug-node"><div class="debug-node-leaf">${nodeSummaryHtml(node)}</div></li>`;
  }
  return `<li class="debug-node"><details open>${nodeSummaryHtml(node)}${inner}</details></li>`;
}

/** The whole tree as one rooted `<ul>` for the in-chat explorer. */
export function debugTreePanelHtml(item, options) {
  return `<ul class="debug-tree">${debugTreeHtml(buildDebugTree(item, options))}</ul>`;
}

/**
 * A self-contained HTML document of the tree for the isolated Artifact Canvas
 * preview, so a turn can be explored full-screen without leaving the chat.
 */
export function debugTreeCanvasHtml(item, options) {
  const tree = buildDebugTree(item, options);
  const toolCount = (Array.isArray(item?.tools) ? item.tools : []).length;
  const header = `Agent turn · ${toolCount} tool call${toolCount === 1 ? '' : 's'} · ${countDebugTreeNodes(tree)} nodes`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Debug tree</title>
<style>
  body { font: 13px/1.5 -apple-system, "SF Pro Text", system-ui, sans-serif; margin: 0; padding: 16px; color: #1d1d1f; background: #fbfbfd; }
  h1 { font-size: 15px; margin: 0 0 2px; }
  .tree-header { font-size: 11.5px; color: #6e6e73; margin-bottom: 12px; }
  .debug-tree { list-style: none; margin: 0; padding-left: 14px; border-left: 1px solid #d8d8dd; }
  .debug-node { margin: 2px 0; }
  .debug-node > details > summary, .debug-node-leaf { display: flex; align-items: baseline; gap: 8px; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
  .debug-node-leaf { cursor: default; }
  .debug-node > details > summary:hover, .debug-node-leaf:hover { background: rgba(0, 0, 0, 0.05); }
  summary { list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: "▸"; color: #8a8a8e; font-size: 10px; }
  details[open] > summary::before { content: "▾"; }
  .debug-node-leaf::before { content: "·"; color: #8a8a8e; width: 10px; }
  .debug-node-label { font-weight: 600; }
  .debug-node-subtitle, .debug-node-meta { color: #6e6e73; font-size: 11.5px; }
  .debug-node-meta { margin-left: auto; font-variant-numeric: tabular-nums; }
  .debug-status { font-size: 10.5px; padding: 0 7px; border-radius: 999px; background: #e8e8ed; }
  .debug-status.ok { background: #d1f0d9; color: #1c6b2e; }
  .debug-status.fail { background: #fbdcdc; color: #8f1f1f; }
  .debug-status.wait { background: #fdeecb; color: #7a5a12; }
  .debug-status.running { background: #d9e7fb; color: #1f4d8f; }
  .debug-node-detail { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 11px; white-space: pre-wrap; background: #f1f1f4; border-radius: 6px; padding: 6px 8px; margin: 4px 0 4px 16px; color: #3a3a3c; }
</style>
</head>
<body>
<h1>Chain-of-thought debug tree</h1>
<div class="tree-header">${escapeHtml(header)}</div>
<ul class="debug-tree">${debugTreeHtml(tree)}</ul>
</body>
</html>`;
}
