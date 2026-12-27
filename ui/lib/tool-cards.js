/**
 * The markup of a turn's plan, tool cards and telemetry. Pure strings in, HTML out, with every
 * piece of tool or model text escaped, so ui/app.js only decides where the cards go.
 */
import { formatDuration } from './charts.js';
import { escapeHtml } from './markdown.js';

export const HUMAN_TOOL_META = {
  list_dir: { label: 'List Folder', summarize: (a) => a.path || '.' },
  read_file: { label: 'Read File', summarize: (a) => a.path ? String(a.path).split('/').pop() : '' },
  read_document: { label: 'Read Document', summarize: (a) => a.path ? String(a.path).split('/').pop() : '' },
  write_file: { label: 'Write File', summarize: (a) => a.path ? String(a.path).split('/').pop() : '' },
  edit_file: { label: 'Edit File', summarize: (a) => a.path ? String(a.path).split('/').pop() : '' },
  move_file: { label: 'Move File', summarize: (a) => `${String(a.source || '').split('/').pop()} → ${String(a.destination || '').split('/').pop()}` },
  undo_file_moves: { label: 'Undo File Moves', summarize: (a) => `${a.count || 1} move${(a.count || 1) === 1 ? '' : 's'}` },
  search_files: { label: 'Search Files', summarize: (a) => a.query || a.root || '' },
  spotlight_search: { label: 'Spotlight Search', summarize: (a) => a.query || '' },
  run_command: { label: 'Shell Command', summarize: (a) => String(a.command || '').split('\n')[0].slice(0, 48) },
  run_applescript: { label: 'AppleScript', summarize: () => 'osascript' },
  run_shortcut: { label: 'Apple Shortcut', summarize: (a) => a.name || '' },
  calculate: { label: 'Calculator', summarize: (a) => a.expression || '' },
  update_plan: { label: 'Task Plan', summarize: (a) => `${a.steps?.length || 0} steps` },
  inspect_media: { label: 'Inspect Media', summarize: (a) => a.path ? String(a.path).split('/').pop() : '' },
  download_media: { label: 'Download Media', summarize: (a) => a.url ? String(a.url).split('/').filter(Boolean).pop() || a.url : '' },
  take_screenshot: { label: 'Take Screenshot', summarize: (a) => a.mode || 'screen' },
  search_web: { label: 'Web Search', summarize: (a) => a.query || '' },
  fetch_url: { label: 'Fetch Page', summarize: (a) => a.url || '' },
  git_op: { label: 'Git Operation', summarize: (a) => `${a.action || 'status'}${a.message ? ` · ${a.message}` : ''}` },
  sqlite_query: { label: 'SQLite Query', summarize: (a) => a.db_path ? String(a.db_path).split('/').pop() : '' },
  docker_op: { label: 'Docker Monitor', summarize: (a) => `${a.action || 'ps'}${a.container_id ? ` · ${a.container_id.slice(0, 8)}` : ''}` },
  delegate_task: { label: 'Delegate Sub-task', summarize: (a) => a.task.slice(0, 50) },
  verify_task: { label: 'Parallel Verification', summarize: (a) => `${String(a.task || '').slice(0, 40)} · ${a.verifiers || 2} verifiers` },
  swarm_tasks: { label: 'Parallel Agent Swarm', summarize: (a) => `${Array.isArray(a.tasks) ? a.tasks.length : 0} parallel sub-agents` },
  open_url: { label: 'Open URL', summarize: (a) => a.url || '' },
  copy_to_clipboard: { label: 'Copy to Clipboard', summarize: (a) => `${String(a.text || '').length} chars` },
  paste_from_clipboard: { label: 'Read Clipboard', summarize: () => 'pbpaste' },
  show_notification: { label: 'Notification', summarize: (a) => a.title || a.message || '' },
  open_app: { label: 'Open App', summarize: (a) => a.name || '' },
  manage_notes: { label: 'Apple Notes', summarize: (a) => `${a.action || 'list'}${a.title ? ` · ${a.title}` : ''}` },
  set_reminder: { label: 'Set Reminder', summarize: (a) => formatDuration(a.seconds || 0) },
  system_stats: { label: 'System Stats', summarize: () => 'CPU, RAM, GPU & Swap' },
  network_usage: { label: 'Network Usage', summarize: () => 'Data used per app & this month' },
  speed_test: { label: 'Speed Test', summarize: () => 'Live internet speed' },
  world_news: { label: 'World News', summarize: () => 'Top global headlines' },
  read_email: { label: 'Email', summarize: () => "Today's messages" },
  daily_briefing: { label: 'Daily Briefing', summarize: () => 'News, email & day summary' },
  large_files: { label: 'Largest Files', summarize: (a) => (Array.isArray(a.folders) && a.folders.length ? a.folders.join(', ') : 'Downloads, Desktop, Documents') },
  add_schedule_item: { label: 'Add Timetable Block', summarize: (a) => `${a.time || ''} ${a.title || ''}`.trim() },
  list_schedule_items: { label: 'Read Timetable', summarize: (a) => (a.today_only ? 'Today' : 'Full week') },
  remove_schedule_item: { label: 'Remove Block', summarize: (a) => a.id || '' },
  list_skills: { label: 'List Skills', summarize: () => '' },
  read_skill: { label: 'Load Skill', summarize: (a) => a.name || '' },
  save_skill: { label: 'Save Skill', summarize: (a) => a.name || '' },
  self_improve: { label: 'Self-Improve Rule', summarize: (a) => a.skill_name || 'LEARNED_FIXES.md' },
  list_knowledge: { label: 'List Knowledge', summarize: () => '' },
  search_knowledge: { label: 'Search Knowledge', summarize: (a) => a.query || '' },
  read_knowledge: { label: 'Read Knowledge', summarize: (a) => a.name || '' },
  save_knowledge: { label: 'Save Knowledge', summarize: (a) => a.name || '' },
};

export function buildPlanHtml(item) {
  const plan = item.plan;
  if (!Array.isArray(plan) || plan.length === 0) return '';
  const done = plan.filter((s) => s.status === 'done').length;
  const rows = plan
    .map((s) => {
      const icon = s.status === 'done' ? '&#10003;' : s.status === 'active' ? '&#9679;' : '&#9675;';
      const cls = s.status === 'done' ? 'done' : s.status === 'active' ? 'active' : 'pending';
      return `<li class="plan-step ${cls}"><span class="plan-icon">${icon}</span><span class="plan-text">${escapeHtml(s.text)}</span></li>`;
    })
    .join('');
  return `<div class="plan-panel"><div class="plan-head"><span>Plan</span><span class="plan-progress">${done}/${plan.length}</span></div><ul class="plan-list">${rows}</ul></div>`;
}

function buildToolBodyHtml(tool, compact = false) {
  if (compact && tool.output) {
    const gist = String(tool.output).trim().split(/\n+/).slice(0, 2).join(' · ').slice(0, 160);
    return `<details class="tool-details"><summary>${escapeHtml(gist)}</summary><pre class="tool-body">${escapeHtml(tool.output)}</pre></details>`;
  }
  const diff = String(tool.diff || '');
  if (diff) {
    const lines = diff.split('\n');
    const shown = lines.slice(0, 140);
    const body = shown
      .map((line) => {
        const cls =
          line.startsWith('+++') || line.startsWith('---')
            ? 'diff-meta'
            : line.startsWith('+')
              ? 'diff-add'
              : line.startsWith('-')
                ? 'diff-del'
                : 'diff-ctx';
        return `<span class="diff-line ${cls}">${escapeHtml(line) || ' '}</span>`;
      })
      .join('');
    const truncated = lines.length > shown.length ? '<span class="diff-line diff-meta">... diff truncated</span>' : '';
    return `<div class="tool-body tool-diff">${body}${truncated}</div>`;
  }

  const output = String(tool.output || '');
  if (output) {
    if (tool.status === 'running' || output.length <= 600) {
      return `<pre class="tool-body">${escapeHtml(output)}</pre>`;
    }
    return `<details class="tool-details"><summary>Output · ${output.split('\n').length} lines</summary><pre class="tool-body">${escapeHtml(output)}</pre></details>`;
  }

  return `<pre class="tool-body">${escapeHtml(JSON.stringify(tool.arguments || {}, null, 2))}</pre>`;
}

/**
 * macOS blocks protected folders (Downloads, Desktop, Documents) with a system
 * dialog the app cannot click. When a tool reports that denial, point at the one
 * place a human can grant it permanently instead of silently failing again.
 */
export function permissionHintHtml(tool) {
  const output = String(tool.output || '');
  if (!output || tool.status === 'running') return '';
  const denied =
    /(?:not authorized|operation not permitted|permission denied|errno -1|tcc|full disk access)/i.test(output);
  if (!denied) return '';
  return `<div class="permission-note">
    <span>macOS blocked a protected folder for this action. Grant it once; LocalGravity's signature is stable now, so it stays granted.</span>
    <button type="button" class="permission-btn" data-privacy-pane="allfiles">Open Privacy settings</button>
  </div>`;
}

export function formatToolDisplayMeta(tool) {
  const meta = HUMAN_TOOL_META[tool.name];
  const label = meta ? meta.label : tool.name;
  let subtitle = '';
  try {
    subtitle = meta?.summarize ? String(meta.summarize(tool.arguments || {}) || '').trim() : '';
  } catch {
    subtitle = '';
  }
  return { label, subtitle };
}

/** `compact` shows each card as its heading and one line, for steps pinned beside a folded turn. */
export function buildToolsHtml(tools = [], { compact = false } = {}) {
  return (tools || [])
    .map((t) => {
      const { label, subtitle } = formatToolDisplayMeta(t);
      const badgeCls = t.status === 'ok' ? 'ok' : t.status === 'fail' ? 'fail' : t.status === 'wait' ? 'wait' : '';
      const badgeLabel =
        t.status === 'ok'
          ? 'Done'
          : t.status === 'fail'
            ? 'Failed'
            : t.status === 'wait'
              ? 'Needs approval'
              : 'Running';
      const durationHtml =
        Number.isFinite(t.durationMs) && t.durationMs > 0
          ? `<span class="tool-duration">${formatDuration(Math.round(t.durationMs / 1000))}</span>`
          : '';
      const thumbs =
        Array.isArray(t.images) && t.images.length > 0
          ? `<div class="media-thumbs">${t.images
              .map((b64) => `<img class="media-thumb" src="${b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`}" alt="Media preview" />`)
              .join('')}</div>`
          : '';

      let approvalHtml = '';
      if (t.approval) {
        approvalHtml = `
          <div class="approval-panel" data-tool-id="${escapeHtml(t.id)}">
            <div class="approval-reason">${escapeHtml(t.approval.reason || 'Approval required')}</div>
            ${
              t.name === 'run_command'
                ? `<input type="text" class="approval-cmd-edit" data-tool-id="${escapeHtml(t.id)}" value="${escapeHtml(t.approval.editedValue ?? t.approval.preview ?? t.arguments?.command ?? '')}" />`
                : `<pre class="tool-body" style="margin:0;">${escapeHtml(t.approval.preview || '')}</pre>`
            }
            <div class="approval-actions">
              <button type="button" class="primary-btn approve-btn" data-tool-id="${escapeHtml(t.id)}">Approve & Run</button>
              <button type="button" class="danger-btn deny-btn" data-tool-id="${escapeHtml(t.id)}">Deny</button>
            </div>
          </div>`;
      }

      return `
        <div class="tool-card" data-card-tool-id="${escapeHtml(t.id)}">
          <div class="tool-head">
            <span class="tool-head-left">
              <span class="tool-name">${escapeHtml(label)}</span>
              ${subtitle ? `<span class="tool-subtitle" title="${escapeHtml(subtitle)}">${escapeHtml(subtitle)}</span>` : ''}
            </span>
            <span class="tool-head-right">${durationHtml}<span class="tool-badge ${badgeCls}">${badgeLabel}</span></span>
          </div>
          ${buildToolBodyHtml(t, compact)}
          ${permissionHintHtml(t)}
          ${thumbs}
          ${approvalHtml}
        </div>`;
    })
    .join('');
}

export function formatTelemetryBadge(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  if (Number.isFinite(usage.durationMs) && usage.durationMs > 0) {
    parts.push(`${(usage.durationMs / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(usage.completionTokens) && usage.completionTokens > 0) {
    parts.push(`${usage.completionTokens} tok`);
    if (Number.isFinite(usage.durationMs) && usage.durationMs >= 300) {
      const tps = (usage.completionTokens / (usage.durationMs / 1000)).toFixed(1);
      parts.push(`${tps} tok/s`);
    }
  }
  return parts.length > 0 ? `<span class="turn-telemetry">${escapeHtml(parts.join(' · '))}</span>` : '';
}
