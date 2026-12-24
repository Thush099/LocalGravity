/**
 * Estimate token usage across conversation messages (~3.5 chars per token + image allowance).
 * Saved reasoning is left out: no provider is ever sent it back.
 */
export function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const msg of messages) {
    total += 8;
    if (typeof msg.content === 'string') {
      total += Math.ceil(msg.content.length / 3.5);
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

const CHARS_PER_TOKEN = 3.5;
const OLD_TOOL_FLOOR = 300;
const NEW_TOOL_FLOOR = 500;
const OLD_TEXT_FLOOR = 800;

/** Cut the middle out of a long text, saying so, and keep both ends. */
function shortenMiddle(text, maxChars, advice = '') {
  if (text.length <= maxChars) return text;
  const notice = `\n... [shortened to fit the model's memory: about ${text.length - maxChars} characters left out.${advice}] ...\n`;
  const room = Math.max(0, maxChars - notice.length);
  const tail = Math.floor(room / 4);
  return text.slice(0, room - tail) + notice + (tail > 0 ? text.slice(-tail) : '');
}

/** The largest per-item cap that keeps the sum of `sizes` within `total`. */
function evenCap(sizes, total) {
  let left = total;
  const ascending = [...sizes].sort((a, b) => a - b);
  for (let i = 0; i < ascending.length; i += 1) {
    const share = Math.floor(left / (ascending.length - i));
    if (ascending[i] > share) return share;
    left -= ascending[i];
  }
  return Infinity;
}

/**
 * Make one request fit a local model's window. Ollama drops the start of an oversized
 * prompt without saying so, which loses the user's request in the middle of a long task.
 * Older tool output shrinks first, then the newest batch shares what is left, then long
 * messages lose their middle. Works on copies: the saved conversation keeps everything.
 */
export function fitMessagesToBudget(messages, budgetTokens) {
  const result = { messages, trimmedTools: 0, trimmedUser: false };
  if (estimateMessagesTokens(messages) <= budgetTokens) return result;

  const out = [...messages];
  result.messages = out;
  const excessChars = () => Math.ceil((estimateMessagesTokens(out) - budgetTokens) * CHARS_PER_TOKEN);
  const lengthOf = (i) => String(out[i].content || '').length;
  const shorten = (i, maxChars, advice) => {
    const content = String(out[i].content || '');
    const next = shortenMiddle(content, maxChars, advice);
    if (next === content) return false;
    out[i] = { ...out[i], content: next };
    return true;
  };

  const lastCall = out.findLastIndex((m) => m.role === 'assistant' && m.toolCalls?.length > 0);
  const lastUser = out.findLastIndex((m) => m.role === 'user' && !m.images?.length);
  const tools = out.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
  // An identical repeat call is blocked as a loop, so point at a smaller read instead.
  const advice = ' If you need the rest, read a smaller part, such as a line range.';

  // Free a quarter of the window at a time. Freeing the exact excess changes an early message
  // on every step, and Ollama then has to read everything after it again.
  const stride = Math.max(1, Math.floor((budgetTokens * CHARS_PER_TOKEN) / 4));
  let toFree = Math.ceil(excessChars() / stride) * stride;
  for (const i of tools.filter((idx) => idx < lastCall)) {
    if (toFree <= 0) break;
    const before = lengthOf(i);
    if (shorten(i, Math.max(OLD_TOOL_FLOOR, before - toFree), advice)) result.trimmedTools += 1;
    toFree -= before - lengthOf(i);
  }

  const newest = tools.filter((idx) => idx > lastCall);
  if (excessChars() > 0 && newest.length > 0) {
    const sizes = newest.map(lengthOf);
    const total = sizes.reduce((sum, n) => sum + n, 0) - excessChars() - newest.length * 4;
    const cap = Math.max(NEW_TOOL_FLOOR, evenCap(sizes, total));
    for (const i of newest) if (shorten(i, cap, advice)) result.trimmedTools += 1;
  }

  for (let i = 0; i < out.length && excessChars() > 0; i += 1) {
    if (i === lastUser || (out[i].role !== 'user' && out[i].role !== 'assistant')) continue;
    shorten(i, Math.max(OLD_TEXT_FLOOR, lengthOf(i) - excessChars()));
  }
  if (excessChars() > 0 && lastUser >= 0) {
    result.trimmedUser = shorten(lastUser, Math.max(OLD_TEXT_FLOOR, lengthOf(lastUser) - excessChars() - 4));
  }
  return result;
}

/**
 * One compaction pass: fold every turn before the tail of `keep` most recent messages into
 * a single summary message. The split lands on a user message (never on a compaction
 * summary), so the retained tail always starts a fresh turn and at most one summary message
 * exists at a time. A pass whose summary would not strictly shrink the conversation is
 * discarded (null) — compaction must never inflate the context it is fixing.
 */
async function compactPass(messages, keep, summarizeFn, signal) {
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
  // Nothing new to fold: summarising a summary costs a model call and loses what it kept.
  if (older.every((m) => m.isCompactionSummary)) return null;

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
    } catch (err) {
      if (signal?.aborted) throw err;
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
  { numCtx = 16384, force = false, summarizeFn, overheadTokens = 0, signal } = {}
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
    const pass = await compactPass(current, keep, summarizeFn, signal);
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
