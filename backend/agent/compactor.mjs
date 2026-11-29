/**
 * Estimate token usage across conversation messages (~3.5 chars per token + image allowance).
 */
export function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const msg of messages) {
    total += 8;
    if (typeof msg.content === 'string') {
      total += Math.ceil(msg.content.length / 3.5);
    }
    if (typeof msg.thinking === 'string') {
      total += Math.ceil(msg.thinking.length / 3.5);
    }
    if (Array.isArray(msg.toolCalls)) {
      total += Math.ceil(JSON.stringify(msg.toolCalls).length / 3.5);
    }
    if (Array.isArray(msg.images)) {
      total += msg.images.length * 768;
    }
  }
  return total;
}

/**
 * Estimate token usage for JSON tool schema definitions (~3.5 chars per token).
 */
export function estimateToolsTokens(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / 3.5);
}

/**
 * One compaction pass: fold every turn before the tail of `keep` most recent messages into
 * a single summary message. The split lands on a user message (never on a compaction
 * summary), so the retained tail always starts a fresh turn and at most one summary message
 * exists at a time. A pass whose summary would not strictly shrink the conversation is
 * discarded (null) — compaction must never inflate the context it is fixing.
 */
async function compactPass(messages, keep, summarizeFn) {
  const systemMessages = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  if (nonSystem.length <= keep) return null;

  let splitIdx = Math.max(0, nonSystem.length - keep);
  while (splitIdx > 0 && (nonSystem[splitIdx].role !== 'user' || nonSystem[splitIdx].isCompactionSummary)) {
    splitIdx--;
  }
  if (splitIdx === 0) return null;

  const older = nonSystem.slice(0, splitIdx);
  const recent = nonSystem.slice(splitIdx);

  const transcript = older
    .map((m) => `[${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${String(m.content || '').slice(0, 600)}`)
    .join('\n');

  const build = (summary) => [
    ...systemMessages,
    {
      role: 'user',
      content: `[Compacted earlier conversation context]\n${summary}`,
      isCompactionSummary: true,
    },
    ...recent,
  ];

  let summary = '';
  if (typeof summarizeFn === 'function') {
    try {
      summary = await summarizeFn(transcript);
    } catch {
      summary = '';
    }
  }
  if (summary) {
    const compactedMessages = build(summary);
    if (estimateMessagesTokens(compactedMessages) < estimateMessagesTokens(messages)) {
      return { messages: compactedMessages, summary };
    }
  }

  // The summarizer failed or its summary would not shrink the context — fall back to a
  // bounded excerpt of the folded turns; if even that cannot shrink, skip the pass.
  const excerpt = older
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-6)
    .map((m) => `${m.role}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 180)}`)
    .join('\n');
  const compactedMessages = build(excerpt);
  if (estimateMessagesTokens(compactedMessages) < estimateMessagesTokens(messages)) {
    return { messages: compactedMessages, summary: excerpt };
  }
  return null;
}

/**
 * Compact older conversation turns into a crisp summary when approaching the context
 * budget, repeating until the result fits (compact-until-under-budget): the first pass
 * keeps the last 4 messages, a second pass folds that tail into the summary too and keeps
 * just the freshest exchange. Each pass must strictly shrink the conversation and the last
 * exchange always survives untouched, so a huge tool output mid-tail can never leave the
 * context over budget and compaction can never eat the open task.
 */
export async function compactConversation(
  messages,
  { numCtx = 16384, force = false, summarizeFn, overheadTokens = 0 } = {}
) {
  const threshold = Math.floor((Number(numCtx) || 16384) * 0.7);
  const overhead = Math.max(0, Number(overheadTokens) || 0);
  const tokensBefore = estimateMessagesTokens(messages) + overhead;

  if (!force && tokensBefore <= threshold) {
    return { messages, compacted: false, passes: 0, tokensBefore, tokensAfter: tokensBefore };
  }

  let current = messages;
  let currentTokens = tokensBefore;
  let summary = '';
  let passes = 0;
  for (const keep of [4, 2]) {
    if (passes > 0 && currentTokens <= threshold) break;
    const pass = await compactPass(current, keep, summarizeFn);
    if (!pass) break;
    current = pass.messages;
    currentTokens = estimateMessagesTokens(current) + overhead;
    summary = pass.summary;
    passes += 1;
  }

  return {
    messages: current,
    compacted: passes > 0,
    summary: passes > 0 ? summary : '',
    passes,
    tokensBefore,
    tokensAfter: currentTokens,
  };
}
