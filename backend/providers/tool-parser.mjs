import crypto from 'node:crypto';

/**
 * Repair the common ways a local model mangles tool-call JSON so the call
 * executes instead of surfacing a parse error and forcing a slow re-emit:
 * single-quoted strings, unquoted keys, Python True/False/None, comments,
 * trailing commas, and truncated (unclosed) output. String-aware so it never
 * corrupts string contents. Only ever used as a fallback after strict
 * JSON.parse has already failed.
 */
function repairLooseJson(input) {
  let s = String(input || '').trim();
  s = s.replace(/^```(?:json|tool_call|tool)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/, '').trim();

  const n = s.length;
  const out = [];
  const stack = [];

  // Advance past whitespace and comments to the next meaningful character.
  const skipTrivia = (start) => {
    let i = start;
    while (i < n) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i += 1; continue; }
      if (c === '/' && s[i + 1] === '/') { while (i < n && s[i] !== '\n') i += 1; continue; }
      if (c === '/' && s[i + 1] === '*') { i += 2; while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i += 1; i += 2; continue; }
      break;
    }
    return i;
  };

  let i = 0;
  while (i < n) {
    const c = s[i];

    // Single- or double-quoted string -> emit a correctly escaped double-quoted string.
    if (c === '"' || c === "'") {
      const quote = c;
      i += 1;
      let content = '';
      while (i < n) {
        const ch = s[i];
        if (ch === '\\') {
          const next = s[i + 1];
          if (next === "'") { content += "'"; i += 2; continue; } // \' -> '
          content += ch + (next || ''); i += 2; continue;
        }
        if (ch === quote) { i += 1; break; }
        if (ch === '"' && quote === "'") { content += '\\"'; i += 1; continue; } // " inside ' -> \"
        content += ch; i += 1;
      }
      out.push('"', content, '"');
      continue;
    }

    // Comments -> drop.
    if (c === '/' && s[i + 1] === '/') { while (i < n && s[i] !== '\n') i += 1; continue; }
    if (c === '/' && s[i + 1] === '*') { i += 2; while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i += 1; i += 2; continue; }

    if (c === '{' || c === '[') { stack.push(c); out.push(c); i += 1; continue; }
    if (c === '}' || c === ']') { stack.pop(); out.push(c); i += 1; continue; }

    // Trailing comma (comma before a closing bracket) -> drop it.
    if (c === ',') {
      const nx = skipTrivia(i + 1);
      if (nx < n && (s[nx] === '}' || s[nx] === ']')) { i += 1; continue; }
      out.push(c); i += 1; continue;
    }

    // Bare word: an unquoted key (before ':'), a JSON/Python literal, or a bare value.
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(s[j])) j += 1;
      const word = s.slice(i, j);
      const nx = skipTrivia(j);
      if (s[nx] === ':') {
        out.push('"', word, '"'); // quote the key
      } else if (word === 'true' || word === 'false' || word === 'null') {
        out.push(word);
      } else if (word === 'True') {
        out.push('true');
      } else if (word === 'False') {
        out.push('false');
      } else if (word === 'None' || word === 'undefined') {
        out.push('null');
      } else {
        out.push('"', word, '"'); // bare value -> string
      }
      i = j;
      continue;
    }

    out.push(c);
    i += 1;
  }

  // Close any containers left open by truncated output.
  while (stack.length) out.push(stack.pop() === '{' ? '}' : ']');
  return out.join('');
}

function parseToolBlock(inner) {
  const id = `fallback_${crypto.randomUUID().slice(0, 8)}`;
  const stripped = String(inner || '')
    .trim()
    .replace(/^```(?:json|tool_call|tool)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/, '')
    .trim();
  try {
    let parsed;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      parsed = JSON.parse(repairLooseJson(stripped));
    }
    const name = parsed?.name || parsed?.tool || parsed?.function?.name;
    const rawArgs =
      parsed?.arguments ??
      parsed?.args ??
      parsed?.parameters ??
      parsed?.input ??
      parsed?.function?.arguments ??
      {};
    const args = typeof rawArgs === 'string' ? JSON.parse(repairLooseJson(rawArgs)) : rawArgs;
    if (!name || typeof name !== 'string') {
      return {
        id,
        name: 'unknown',
        arguments: {},
        parseError: 'Missing tool "name" inside tool_call block.',
      };
    }
    return {
      id,
      name,
      arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
    };
  } catch (err) {
    return {
      id,
      name: 'invalid_tool_call',
      arguments: {},
      parseError: `Malformed tool call JSON: ${err.message}`,
    };
  }
}

/**
 * Separate inline <think>...</think> blocks from assistant text if a model emits thinking inline.
 */
export function extractInlineThinking(text) {
  let input = String(text || '');
  const thoughts = [];
  // Chat templates often open the thinking block themselves, so the reply can start inside
  // it: everything before a closing tag that has no opening tag is thinking.
  // Backticks mean the reply is talking about the tag, not using it.
  const orphanClose = /^((?:(?!<think>)[\s\S])*?)(?<!`)<\/think>(?!`)/i.exec(input);
  if (orphanClose) {
    if (orphanClose[1].trim()) thoughts.push(orphanClose[1].trim());
    input = input.slice(orphanClose[0].length);
  }
  const thinkRe = /<think>\s*([\s\S]*?)\s*<\/think>/gi;
  let cleaned = input.replace(thinkRe, (_m, inner) => {
    if (inner && inner.trim()) thoughts.push(inner.trim());
    return '';
  });
  // A block that never closes was cut off mid-thought; none of it is an answer.
  cleaned = cleaned.replace(/(?<!`)<think>(?!`)([\s\S]*)$/i, (_m, inner) => {
    if (inner.trim()) thoughts.push(inner.trim());
    return '';
  });
  return {
    cleanedText: cleaned.trim(),
    thinkingText: thoughts.join('\n\n'),
  };
}

const PARAMETER_RE = /<parameter=([\w.-]+)>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/gi;

/**
 * Convert one plain-text parameter to the type its tool declares. Strings are returned
 * untouched: file content that happens to look like JSON must be written as it is.
 */
function coerceParameter(raw, schema) {
  // The format puts values on their own lines; drop that framing but keep indentation.
  const value = raw.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  const type = schema?.type;
  if (type === 'number' || type === 'integer') {
    const number = Number(value.trim());
    return value.trim() && Number.isFinite(number) ? number : value;
  }
  if (type === 'boolean') {
    if (/^\s*true\s*$/i.test(value)) return true;
    if (/^\s*false\s*$/i.test(value)) return false;
    return value;
  }
  if (type === 'array' || type === 'object') {
    try {
      return JSON.parse(value);
    } catch {
      try {
        return JSON.parse(repairLooseJson(value));
      } catch {
        return value;
      }
    }
  }
  return value;
}

/** Parse Qwen's native `<parameter=key>value</parameter>` arguments, or null if there are none. */
function parseXmlArguments(name, inner, tools) {
  if (!/<parameter=/i.test(inner)) return null;
  const tool = (tools || []).find((t) => t?.function?.name === name);
  const properties = tool?.function?.parameters?.properties || {};
  const args = {};
  for (const [, key, raw] of inner.matchAll(PARAMETER_RE)) {
    args[key] = coerceParameter(raw, properties[key]);
  }
  return args;
}

/**
 * Parse fallback tool calls emitted inside <tool_call>...</tool_call>, ```tool_call fences,
 * <function=name>...</function> (JSON or Qwen XML arguments), or standalone ```json blocks.
 * `tools` supplies the schemas used to type XML arguments, which carry no types themselves.
 */
export function extractFallbackToolCalls(text, tools = []) {
  const input = String(text || '');
  const toolCalls = [];
  const tagRe = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi;
  const fenceRe = /```tool_call\s*\r?\n([\s\S]*?)\r?\n```/gi;
  const fnTagRe = /<function=([a-zA-Z0-9_]+)>([\s\S]*?)(?:<\/function>|(?=<function=)|$)/gi;
  const jsonFenceRe = /```json\s*\r?\n([\s\S]*?)\r?\n```/gi;

  // A missing closing tag is forgiven only when arguments follow; otherwise the reply is
  // explaining the format, and treating that as a call would eat the rest of the answer.
  const isOnlyMentioned = (full, inner) => !/<\/(?:function|tool_call)>\s*$/i.test(full) && !/<parameter=|<function=|^\s*\{/i.test(inner);

  const collectFunctionTags = (source) =>
    source.replace(fnTagRe, (full, fnName, inner) => {
      if (isOnlyMentioned(full, inner)) return full;
      const name = fnName.trim();
      const xmlArgs = parseXmlArguments(name, inner, tools);
      const parsed = xmlArgs ? { arguments: xmlArgs } : safeParseArguments(inner.trim());
      toolCalls.push({
        id: `fallback_${crypto.randomUUID().slice(0, 8)}`,
        name,
        arguments: parsed.arguments,
        ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
      });
      return '';
    });

  let cleanedText = input.replace(tagRe, (full, inner) => {
    if (isOnlyMentioned(full, inner)) return full;
    if (/<function=/i.test(inner)) collectFunctionTags(inner);
    else toolCalls.push(parseToolBlock(inner));
    return '';
  });

  cleanedText = cleanedText.replace(fenceRe, (_full, inner) => {
    toolCalls.push(parseToolBlock(inner));
    return '';
  });

  cleanedText = collectFunctionTags(cleanedText);

  if (toolCalls.length === 0) {
    cleanedText = cleanedText.replace(jsonFenceRe, (full, inner) => {
      const trimmed = inner.trim();
      if (!trimmed.startsWith('{')) return full;
      try {
        const candidate = JSON.parse(repairLooseJson(trimmed));
        const hasToolKey = typeof (candidate?.name || candidate?.tool || candidate?.function?.name) === 'string';
        const hasArgsKey =
          candidate?.arguments !== undefined ||
          candidate?.args !== undefined ||
          candidate?.parameters !== undefined ||
          candidate?.function?.arguments !== undefined;
        if (hasToolKey && hasArgsKey) {
          toolCalls.push(parseToolBlock(trimmed));
          return '';
        }
      } catch {
        // Keep regular JSON code block intact
      }
      return full;
    });
  }

  cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n').trim();

  return { cleanedText, toolCalls };
}

/**
 * When a reply runs out of room inside a tool call, JSON repair would happily close the
 * unfinished arguments and, for example, write half a file. Refuse that last call instead.
 */
export function refuseCutOffCall(toolCalls, truncated) {
  if (!truncated || toolCalls.length === 0) return toolCalls;
  const last = toolCalls.at(-1);
  return [
    ...toolCalls.slice(0, -1),
    { ...last, parseError: 'The reply was cut off before this call was finished, so nothing was run' },
  ];
}

export function safeParseArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { arguments: rawArgs };
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { arguments: {} };
    try {
      const parsed = JSON.parse(trimmed);
      return { arguments: parsed && typeof parsed === 'object' ? parsed : {} };
    } catch {
      try {
        const repaired = JSON.parse(repairLooseJson(trimmed));
        return { arguments: repaired && typeof repaired === 'object' ? repaired : {} };
      } catch (err) {
        return { arguments: {}, parseError: `Malformed tool arguments JSON: ${err.message}` };
      }
    }
  }
  return { arguments: {} };
}

/**
 * Read a fetch Response body line-by-line cleanly without duplicating buffer logic across providers.
 *
 * `idleTimeoutMs` guards against a wedged stream: a model runner (or a proxy) that stops sending
 * bytes without closing the socket would otherwise hang the turn forever. This is an IDLE timeout,
 * not a total-duration cap, so long generations that keep streaming are never interrupted.
 * `stallDetail` tailors the stall error to the provider (local Ollama vs. a cloud endpoint).
 */
export async function readResponseLines(
  response,
  onLine,
  { idleTimeoutMs = 0, stallDetail = DEFAULT_STALL_DETAIL } = {}
) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    let chunk;
    try {
      chunk = await readWithIdleGuard(reader, idleTimeoutMs, stallDetail);
    } catch (err) {
      if (err?.code === 'STREAM_STALLED') {
        await reader.cancel().catch(() => {});
      }
      throw err;
    }
    const { done, value } = chunk;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line) await onLine(line);
    }
  }
  const tail = buffer.replace(/\r$/, '');
  if (tail) await onLine(tail);
}

/**
 * Await the next stream chunk, rejecting if no bytes arrive for `idleTimeoutMs`.
 * Disabled entirely when `idleTimeoutMs` is 0 or not a positive number.
 */
const DEFAULT_STALL_DETAIL =
  'Ollama may be out of memory or its runner wedged — the turn was stopped instead of hanging. ' +
  'Try again, or free up memory first.';

async function readWithIdleGuard(reader, idleTimeoutMs, stallDetail = DEFAULT_STALL_DETAIL) {
  const ms = Number(idleTimeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return reader.read();

  let timer;
  const stall = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const waited = ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms)}ms`;
      const err = new Error(`The model stalled: no output for ${waited}. ${stallDetail}`);
      err.code = 'STREAM_STALLED';
      reject(err);
    }, ms);
    // Deliberately ref'd: while we wait for a chunk, the watchdog is the only thing
    // guaranteeing this promise settles. An unref'd timer lets the event loop drain
    // and the read promise is abandoned ("event loop has already resolved"), which
    // is exactly what CI hit on Node 22.
  });

  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}
