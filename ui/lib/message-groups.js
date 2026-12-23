/**
 * Turns a session's stored messages into the items the chat shows: one per user message, one
 * per assistant turn (with its tool results folded in), one per compaction summary. DOM-free
 * so it can be unit-tested; ui/app.js draws the items.
 */

export function groupMessagesForDisplay(messages = []) {
  const items = [];
  let currentAssistant = null;
  let skillUsed = null;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === 'user') {
      if (msg.isCompactionSummary) {
        items.push({ type: 'compaction', content: msg.content, rawStartIndex: i, rawEndIndex: i });
      } else {
        currentAssistant = null;
        // Stored with the request, because the reply may take several messages.
        skillUsed = msg.skillUsed || null;
        items.push({ type: 'user', msg, rawStartIndex: i, rawEndIndex: i });
      }
    } else if (msg.role === 'assistant') {
      if (!currentAssistant) {
        currentAssistant = {
          type: 'assistant',
          rawStartIndex: i,
          rawEndIndex: i,
          thinking: [],
          tools: [],
          content: '',
          plan: null,
          selfImprovedLessons: [],
          skillUsed,
          usage: null,
          isError: false,
        };
        items.push(currentAssistant);
      } else {
        currentAssistant.rawEndIndex = i;
      }
      if (msg.thinking) currentAssistant.thinking.push(msg.thinking);
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          currentAssistant.tools.push({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
            status: 'done',
            output: '',
            diff: '',
            images: [],
          });
        }
      }
      if (msg.content) {
        currentAssistant.content += (currentAssistant.content ? '\n\n' : '') + msg.content;
      }
      if (msg.usage) currentAssistant.usage = msg.usage;
      if (msg.isError) currentAssistant.isError = true;
      currentAssistant.truncated = Boolean(msg.truncated);
      currentAssistant.stoppedEarly = Boolean(msg.stoppedEarly);
    } else if (msg.role === 'tool' && currentAssistant) {
      currentAssistant.rawEndIndex = i;
      const toolEntry = currentAssistant.tools.find((t) => t.id === msg.toolCallId);
      if (toolEntry) {
        toolEntry.output = msg.content || '';
        toolEntry.diff = msg.diff || '';
        toolEntry.images = msg.images || [];
        if (toolEntry.name === 'update_plan') {
          currentAssistant.plan = parsePlanFromOutput(msg.content || '');
        }
        const out = String(msg.content || '');
        const exitNonZero = /^Exit code:\s*(?!0\b)\d+/m.test(out);
        const heuristicFailed =
          out.startsWith('Blocked') ||
          out.startsWith('User denied') ||
          out.startsWith('Tool ') ||
          out.startsWith('[Self-Healing Loop Breaker]') ||
          out.includes('failed') ||
          exitNonZero;
        // Prefer the tool's real ok flag; fall back to output heuristics for older sessions.
        const failed = typeof msg.ok === 'boolean' ? !msg.ok : heuristicFailed;
        toolEntry.status = failed ? 'fail' : 'ok';
      }
    }
  }
  return items;
}

export function parsePlanFromOutput(output) {
  const lines = String(output || '').split('\n');
  const steps = [];
  for (const line of lines) {
    const m = /^\[([x>\s])\]\s*(.+)$/.exec(line.trim());
    if (m) {
      const mark = m[1].trim();
      steps.push({ text: m[2].trim(), status: mark === 'x' ? 'done' : mark === '>' ? 'active' : 'pending' });
    }
  }
  return steps.length > 0 ? steps : null;
}

/**
 * Add a reply that was on screen to a chat that was reloaded without it: a stopped turn whose
 * text did not reach the disk, or a finished one when the reload failed. A chat that already
 * ends in a written reply is returned untouched.
 */
export function keepPartialReply(messages, reply) {
  const last = messages.at(-1);
  if (!String(reply.content || '').trim() || (last?.role === 'assistant' && last.content)) return messages;
  return [...messages, { role: 'assistant', ...reply }];
}
