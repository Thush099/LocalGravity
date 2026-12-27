import crypto from 'node:crypto';
import { fetchWithRetry } from './http-retry.mjs';
import { readResponseLines, safeParseArguments, refuseCutOffCall } from './tool-parser.mjs';

/** Matches the cloud adapters: a silent provider cut must stop the turn, not hang it. */
const CLOUD_STREAM_IDLE_TIMEOUT_MS = 180000;
const CLOUD_STALL_DETAIL =
  'The provider sent nothing further and never closed the stream — the turn was stopped ' +
  'instead of hanging. Try again.';

function toAnthropicPayload(messages, tools) {
  const systemParts = [];
  const outMessages = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }

    if (msg.role === 'tool') {
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId || 'tool_0',
        content: Array.isArray(msg.images) && msg.images.length > 0
          ? [
              { type: 'text', text: msg.content || '' },
              ...msg.images.map((b64) => ({
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: b64.replace(/^data:[^;]+;base64,/, '') },
              })),
            ]
          : msg.content || '',
      };
      const prev = outMessages[outMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content[0]?.type === 'tool_result') {
        prev.content.push(toolResultBlock);
      } else {
        outMessages.push({ role: 'user', content: [toolResultBlock] });
      }
      continue;
    }

    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const blocks = [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const tc of msg.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: tc.arguments || {},
        });
      }
      outMessages.push({ role: 'assistant', content: blocks });
      continue;
    }

    if (Array.isArray(msg.images) && msg.images.length > 0) {
      outMessages.push({
        role: msg.role,
        content: [
          ...msg.images.map((b64) => ({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: b64.replace(/^data:[^;]+;base64,/, '') },
          })),
          { type: 'text', text: msg.content || '' },
        ],
      });
      continue;
    }

    outMessages.push({ role: msg.role, content: msg.content || '' });
  }

  const anthropicTools = Array.isArray(tools)
    ? tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }))
    : undefined;

  return { system: systemParts.join('\n\n'), messages: outMessages, tools: anthropicTools };
}

export async function streamAnthropicChat({
  baseUrl = 'https://api.anthropic.com',
  apiKey,
  model = 'claude-sonnet-5-6',
  messages,
  tools,
  thinking = false,
  signal,
  onEvent,
  retryOptions,
  idleTimeoutMs = CLOUD_STREAM_IDLE_TIMEOUT_MS,
}) {
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/v1/messages`;
  const payload = toAnthropicPayload(messages, tools);

  const body = {
    model,
    // Thinking counts towards this too. Every Claude model still offered allows at least 64K.
    max_tokens: 64000,
    stream: true,
    messages: payload.messages,
  };
  if (thinking === true) body.thinking = { type: 'enabled', budget_tokens: 8192 };
  if (payload.system) body.system = payload.system;
  if (payload.tools && payload.tools.length > 0) body.tools = payload.tools;

  const res = await fetchWithRetry(
    globalThis.fetch,
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey || '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal,
    },
    retryOptions
  );

  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 404 && errText.includes('not_found_error')) {
      const current = /haiku/i.test(model) ? 'claude-haiku-5-5' : 'claude-sonnet-5-6';
      throw new Error(`The Claude model "${model}" is no longer available. Choose ${current} from the model menu instead.`);
    }
    throw new Error(`Anthropic error (${res.status}): ${errText}`);
  }

  let content = '';
  let thinkingText = '';
  const blocks = new Map();
  let usage = {};
  let currentEvent = '';
  let truncated = false;

  await readResponseLines(res, (line) => {
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;

    let evt;
    try {
      evt = JSON.parse(raw);
    } catch {
      return;
    }

    const evtType = evt.type || currentEvent;
    currentEvent = '';

    if (evtType === 'content_block_start' && evt.content_block) {
      blocks.set(evt.index, {
        type: evt.content_block.type,
        id: evt.content_block.id || `toolu_${crypto.randomUUID().slice(0, 8)}`,
        name: evt.content_block.name || '',
        rawJson: '',
      });
    } else if (evtType === 'content_block_delta' && evt.delta) {
      if (evt.delta.type === 'thinking_delta' && evt.delta.thinking) {
        thinkingText += evt.delta.thinking;
        onEvent?.({ type: 'thinking_delta', text: evt.delta.thinking });
      } else if (evt.delta.type === 'text_delta' && evt.delta.text) {
        content += evt.delta.text;
        onEvent?.({ type: 'text_delta', text: evt.delta.text });
      } else if (evt.delta.type === 'input_json_delta' && evt.delta.partial_json) {
        const blk = blocks.get(evt.index);
        if (blk) blk.rawJson += evt.delta.partial_json;
      }
    } else if (evtType === 'error') {
      throw new Error(`Anthropic error: ${evt.error?.message || raw}`);
    } else if (evtType === 'message_delta') {
      if (evt.delta?.stop_reason === 'max_tokens') truncated = true;
      if (evt.delta?.stop_reason === 'refusal') {
        throw new Error('Claude declined this request. Try wording it differently, or choose another model.');
      }
      if (evt.usage) usage = { completionTokens: evt.usage.output_tokens || 0 };
    }
  }, { idleTimeoutMs, stallDetail: CLOUD_STALL_DETAIL });

  const toolCalls = [];
  for (const [, blk] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
    if (blk.type === 'tool_use') {
      const parsed = blk.rawJson ? safeParseArguments(blk.rawJson) : { arguments: {} };
      toolCalls.push({
        id: blk.id,
        name: blk.name,
        arguments: parsed.arguments,
        ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
      });
    }
  }

  return { content, thinking: thinkingText, toolCalls: refuseCutOffCall(toolCalls, truncated), usage, truncated };
}
