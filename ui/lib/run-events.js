/**
 * How the events of a running turn change the live reply. DOM-free so a run can be replayed
 * in a test; ui/app.js handles the events that touch the rest of the page (toasts, the
 * context meter, the selected model) and draws the result.
 */

export function newLiveItem() {
  return {
    type: 'assistant',
    isStreaming: true,
    thinking: [],
    tools: [],
    content: '',
    plan: null,
    selfImprovedLessons: [],
  };
}

export function applyRunEvent(item, evt) {
  if (evt.type === 'thinking_delta') {
    item.thinking.push(evt.text);
  } else if (evt.type === 'text_delta') {
    item.content += evt.text;
  } else if (evt.type === 'response_reset') {
    // Tool-step narration is not the answer: drop it from the live bubble before the tool runs.
    item.content = '';
  } else if (evt.type === 'plan_update') {
    item.plan = Array.isArray(evt.plan) ? evt.plan : null;
  } else if (evt.type === 'tool_call') {
    item.tools.push({
      id: evt.toolCallId,
      name: evt.name,
      arguments: evt.arguments,
      status: 'running',
      output: '',
      diff: '',
      images: [],
      startedAt: Date.now(),
    });
  } else if (evt.type === 'approval_required') {
    const t = item.tools.find((x) => x.id === evt.toolCallId);
    if (t) {
      t.status = 'wait';
      t.approval = { reason: evt.reason, preview: evt.preview };
    }
  } else if (evt.type === 'tool_output') {
    const t = item.tools.find((x) => x.id === evt.toolCallId);
    if (t) t.output += evt.text;
  } else if (evt.type === 'tool_result') {
    const t = item.tools.find((x) => x.id === evt.toolCallId);
    if (t) {
      t.approval = null;
      t.status = evt.ok ? 'ok' : 'fail';
      t.output = evt.output || '';
      t.diff = evt.diff || '';
      t.images = evt.images || [];
      t.durationMs = t.startedAt ? Date.now() - t.startedAt : null;
    }
  } else if (evt.type === 'skill_used') {
    item.skillUsed = evt.slug;
  } else if (evt.type === 'self_improved' && Array.isArray(evt.lessons)) {
    for (const lesson of evt.lessons) {
      if (!item.selfImprovedLessons.includes(lesson)) item.selfImprovedLessons.push(lesson);
    }
  }
}
