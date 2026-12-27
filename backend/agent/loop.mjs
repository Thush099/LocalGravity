import os from 'node:os';
import path from 'node:path';
import { runInstantAction } from '../actions.mjs';
import { ensureKnowledgeSeeded, listKnowledge, olderMemories, readKnowledge, recallKnowledge } from '../knowledge-engine.mjs';
import { streamAnthropicChat } from '../providers/anthropic.mjs';
import { DEFAULT_OLLAMA_URL, streamOllamaChat } from '../providers/ollama.mjs';
import { CLOUD_CONTEXT_WINDOW, CLOUD_PRESETS, streamOpenAIChat } from '../providers/openai-compat.mjs';
import { extractInlineThinking } from '../providers/tool-parser.mjs';
import { listSkills, readSkill, syncStarterSkills } from '../skills-engine.mjs';
import { getRepoPath, getRuntimePaths } from '../state/paths.mjs';
import { saveConfig, saveSession } from '../state/storage.mjs';
import { executeToolCall, evaluateToolSafety, generateToolPreview, TOOL_DEFINITIONS } from '../tools/registry.mjs';
import { compactConversation, estimateMessagesTokens, estimateToolsTokens, fitMessagesToBudget } from './compactor.mjs';
import { buildSystemPrompt, buildTurnContext, memoryChars, SKILL_STEPS_CHARS } from './prompt.mjs';
import {
  buildAnswerStyleBlueprint,
  classifyQueryIntent,
  resolveEffectiveThinking,
  selectSamplingOptions,
} from './query-intelligence.mjs';
import { selectRelevantSkills } from './skill-match.mjs';
import { compactToolDefinitions, OWN_SOURCE_RE, selectToolsForTurn } from './tool-selector.mjs';
import { answerDirectSystemStatus, answerDirectWeather, answerDirectLargeFiles } from './direct-status.mjs';
import { isHereListRequest, matchNamedHomeList, tryFastAnswer } from '../tools/fast-answer.mjs';
import {
  AUTO_LEARNED_SKILL,
  loadLearnedFixesExcerpt,
  normalizeToolCall,
  persistTurnLearnings,
  synthesizeFallbackOutput,
  TurnStruggleTracker,
} from './self-improver.mjs';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.heic', '.gif', '.tiff', '.bmp']);
const seededRoots = new Set();
/** Tools whose arguments depend on the current time, so the prompt must state it. */
const CLOCK_TOOLS = new Set(['set_reminder', 'list_schedule_items', 'add_schedule_item', 'daily_briefing']);

export function resolveProviderChatFn(providerConfig = {}) {
  const provider = providerConfig.provider || 'ollama';
  const fallbackProviders = Array.isArray(providerConfig.fallbackProviders) ? providerConfig.fallbackProviders : [];

  const primaryFn = (req) => {
    if (provider === 'ollama') {
      return streamOllamaChat({
        baseUrl: providerConfig.ollamaUrl || DEFAULT_OLLAMA_URL,
        model: providerConfig.model || 'qwen3.5:4b',
        messages: req.messages,
        tools: req.tools,
        thinking: req.thinking ?? providerConfig.thinking ?? false,
        sampling: req.sampling,
        numCtx: providerConfig.numCtx || 8192,
        signal: req.signal,
        onEvent: req.onEvent,
      });
    }

    if (provider === 'anthropic') {
      const apiKey = providerConfig.apiKeys?.anthropic || providerConfig.apiKey || '';
      return streamAnthropicChat({
        baseUrl: providerConfig.customBaseUrl || CLOUD_PRESETS.anthropic.baseUrl,
        apiKey,
        model: providerConfig.model || CLOUD_PRESETS.anthropic.defaultModel,
        messages: req.messages,
        tools: req.tools,
        thinking: req.thinking ?? providerConfig.thinking ?? false,
        signal: req.signal,
        onEvent: req.onEvent,
      });
    }

    const preset = CLOUD_PRESETS[provider] || CLOUD_PRESETS.custom;
    const baseUrl =
      provider === 'custom'
        ? providerConfig.customBaseUrl || preset.baseUrl
        : preset.baseUrl;
    const apiKey = providerConfig.apiKeys?.[provider] || providerConfig.apiKey || '';
    const extraH = providerConfig.customHeaders || {};
    if (provider === 'openrouter' && !extraH['HTTP-Referer']) {
      extraH['HTTP-Referer'] = 'https://github.com/Thush099/LocalGravity';
      extraH['X-Title'] = 'LocalGravity';
    }
    return streamOpenAIChat({
      baseUrl,
      apiKey,
      model: providerConfig.model || preset.defaultModel,
      messages: req.messages,
      tools: req.tools,
      thinking: req.thinking ?? providerConfig.thinking ?? false,
      signal: req.signal,
      onEvent: req.onEvent,
      extraHeaders: extraH,
    });
  };

  if (fallbackProviders.length === 0) return primaryFn;

  return async (req) => {
    let lastErr;
    try {
      return await primaryFn(req);
    } catch (err) {
      lastErr = err;
      // A user abort is not a provider failure — never fail over past a cancellation.
      if (req.signal?.aborted) throw err;
      req.onEvent?.({ type: 'text_delta', text: `\n[Primary provider failed: ${err.message}. Trying fallback...]\n` });
    }

    for (const fb of fallbackProviders) {
      if (req.signal?.aborted) throw lastErr;
      try {
        const fbConfig = { ...providerConfig, provider: fb.provider, model: fb.model || providerConfig.model };
        const fbFn = resolveProviderChatFn({ ...fbConfig, fallbackProviders: [] });
        return await fbFn(req);
      } catch (err) {
        lastErr = err;
        if (req.signal?.aborted) throw err;
      }
    }
    throw lastErr;
  };
}

async function prepareAttachmentContext(attachments = [], paths) {
  const images = [];
  const notes = [];

  for (const rawPath of attachments) {
    if (!rawPath) continue;
    const ext = path.extname(String(rawPath)).toLowerCase();
    notes.push(`- Attached path: ${rawPath}`);
    if (IMAGE_EXTENSIONS.has(ext)) {
      const inspected = await executeToolCall({ name: 'inspect_media', args: { path: rawPath } }, { paths });
      if (inspected.ok && Array.isArray(inspected.images)) {
        images.push(...inspected.images);
      }
    }
  }
  return { images, notes };
}

//
// Tool-output budgets for model context. Older tool outputs only need to be
// recognisable, so they are cut hard; the most recent few still matter for the
// ongoing turn, so they get a much larger budget — but never unbounded, because
// one giant file dump, docker log, or git diff can blow the whole context window
// in a single message. Pure and unit-tested.
const OLDER_TOOL_TRIM_ABOVE = 2400;
const OLDER_TOOL_KEEP_HEAD = 2200;
const RECENT_TOOL_TRIM_ABOVE = 12000;
const RECENT_TOOL_KEEP_HEAD = 8000;
const RECENT_TOOL_KEEP_TAIL = 2000;

/// Cap one tool output to the budget for its recency. Recent outputs keep their
/// head *and* tail (results usually sit at the end); older ones keep only a head.
/// Pure and unit-tested.
export function capToolOutput(rawContent, isRecent) {
  const content = String(rawContent || '');
  if (isRecent) {
    if (content.length <= RECENT_TOOL_TRIM_ABOVE) return content;
    const omitted = content.length - RECENT_TOOL_KEEP_HEAD - RECENT_TOOL_KEEP_TAIL;
    return `${content.slice(0, RECENT_TOOL_KEEP_HEAD)}\n... [tool output truncated: ${omitted} characters omitted for context size] ...\n${content.slice(-RECENT_TOOL_KEEP_TAIL)}`;
  }
  if (content.length <= OLDER_TOOL_TRIM_ABOVE) return content;
  return `${content.slice(0, OLDER_TOOL_KEEP_HEAD)}\n... [earlier tool output truncated for speed]`;
}

/** The readable part of a reply that was cut short: no reasoning, no half-written tool call. */
function readablePart(text) {
  return extractInlineThinking(text).cleanedText.replace(/<(?:tool_call>|function=)[\s\S]*$/i, '').trim();
}

export function buildModelMessages(systemPrompt, sessionMessages, provider = 'ollama') {
  const out = [{ role: 'system', content: systemPrompt }];
  const isAnthropic = provider === 'anthropic';
  let pendingToolImages = [];
  let unanswered = new Map();

  // Stop can leave calls without a result, and cloud providers then refuse the whole
  // conversation, so every later message in that chat would fail.
  const answerCancelledCalls = () => {
    for (const [id, name] of unanswered) {
      out.push({ role: 'tool', toolCallId: id, toolName: name, ok: false, content: 'Cancelled by the user.' });
    }
    unanswered = new Map();
  };

  const flushImages = () => {
    if (!isAnthropic && pendingToolImages.length > 0) {
      out.push({
        role: 'user',
        content: '[Visual media inspection frames attached from inspect_media]',
        images: pendingToolImages,
      });
    }
    pendingToolImages = [];
  };

  const totalCount = sessionMessages.length;
  for (let idx = 0; idx < totalCount; idx++) {
    const msg = sessionMessages[idx];
    if (msg.role === 'system') continue;
    // An empty reply says nothing, and Anthropic refuses a conversation that holds one.
    if (msg.role === 'assistant' && !msg.toolCalls?.length && !String(msg.content || '').trim()) continue;
    if (msg.role !== 'tool') {
      answerCancelledCalls();
      flushImages();
      out.push(msg);
      unanswered = new Map((msg.toolCalls || []).map((tc) => [tc.id, tc.name]));
    } else {
      unanswered.delete(msg.toolCallId);
      // Cap tool outputs before they reach the model: older ones aggressively (they only
      // need to stay recognisable), the most recent few generously but still bounded.
      const isRecentTool = idx >= totalCount - 4;
      const trimmedContent = capToolOutput(msg.content, isRecentTool);
      const toolMsg = { ...msg, content: trimmedContent };
      if (Array.isArray(msg.images) && msg.images.length > 0) {
        pendingToolImages.push(...msg.images);
        if (!isAnthropic) {
          // Ollama / OpenAI-compatible providers receive these frames via the synthetic
          // user message from flushImages(). Strip them from the tool message so the same
          // vision frames are never uploaded twice (which double-bills context tokens).
          delete toolMsg.images;
        }
      }
      out.push(toolMsg);
    }
  }
  answerCancelledCalls();
  flushImages();
  return out;
}

/**
 * Execute an iterative ReAct agent turn with streaming events, interactive approval, vision feedback,
 * and autonomous self-healing / mistake learning.
 */
export async function runAgentTurn({
  session,
  userMessage,
  attachments = [],
  paths = getRuntimePaths(),
  providerConfig = {},
  isHeadless = false,
  allowAutoRun = false,
  maxSteps = 25,
  chatFn,
  onEvent,
  requestApproval,
  abortSignal,
  persistSession = true,
  mode = 'auto',
  cwd,
  instantAction,
}) {
  const turnStartedAt = Date.now();
  if (!seededRoots.has(paths.root)) {
    await syncStarterSkills(paths);
    await ensureKnowledgeSeeded(paths);
    seededRoots.add(paths.root);
  }

  const attached = await prepareAttachmentContext(attachments, paths);
  const fullUserText =
    attached.notes.length > 0
      ? `${String(userMessage || '').trim()}\n\n[Attached files]\n${attached.notes.join('\n')}`
      : String(userMessage || '').trim();

  if (!Array.isArray(session.messages)) session.messages = [];
  if (fullUserText || attached.images.length > 0) {
    session.messages.push({
      role: 'user',
      content: fullUserText,
      attachments: attachments.length > 0 ? attachments : undefined,
      images: attached.images.length > 0 ? attached.images : undefined,
      createdAt: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
    if (persistSession) await saveSession(session, paths);
  }

  const provider = providerConfig.provider || 'ollama';
  // The installed app's server runs from "/", so relative paths need a real starting point.
  cwd ||= os.homedir();

  // Instant actions run deterministically on-device with no model round-trip, so the
  // common Mac lookups answer immediately instead of waiting on local inference.
  if (instantAction) {
    const result = await runInstantAction(instantAction, { paths, cwd });
    const content = `**${result.title}** — ran on your Mac\n\n${result.output}`;
    const usage = { durationMs: Math.max(1, Date.now() - turnStartedAt), model: '' };
    session.messages.push({ role: 'assistant', content, usage, createdAt: new Date().toISOString() });
    session.updatedAt = new Date().toISOString();
    if (persistSession) await saveSession(session, paths);
    onEvent?.({ type: 'text_delta', text: content });
    onEvent?.({ type: 'done', status: result.ok ? 'completed' : 'error', usage });
    return { session, status: result.ok ? 'completed' : 'error' };
  }

  // Direct system-status questions ("how much RAM is free", "disk space left",
  // "battery level", "how long has this been up") are single lookups needing no
  // interpretation, so answer them on device without waiting on local inference.
  if (provider === 'ollama' && attachments.length === 0) {
    const statusAnswer =
      (await answerDirectSystemStatus(fullUserText)) ||
      (await answerDirectWeather(fullUserText)) ||
      (await answerDirectLargeFiles(fullUserText)) ||
      tryFastAnswer(fullUserText);
    if (statusAnswer) {
      const usage = { durationMs: Math.max(1, Date.now() - turnStartedAt), model: '' };
      session.messages.push({ role: 'assistant', content: statusAnswer.answer, usage, createdAt: new Date().toISOString() });
      session.updatedAt = new Date().toISOString();
      if (persistSession) await saveSession(session, paths);
      onEvent?.({ type: 'text_delta', text: statusAnswer.answer });
      onEvent?.({ type: 'done', status: 'completed', usage });
      return { session, status: 'completed' };
    }
  }

  const directListPath = (() => {
    if (provider !== 'ollama' || attachments.length > 0) return null;
    const named = matchNamedHomeList(fullUserText);
    if (named) return path.join(os.homedir(), named.label);
    if (isHereListRequest(fullUserText)) return cwd;
    return null;
  })();

  if (directListPath) {
    const toolCallId = `direct_list_${Date.now().toString(36)}`;
    const args = { path: directListPath, recursive: false, max_entries: 50 };
    onEvent?.({ type: 'tool_call', toolCallId, name: 'list_dir', arguments: args });
    const result = await executeToolCall({ name: 'list_dir', args }, { paths, cwd });
    onEvent?.({ type: 'tool_result', toolCallId, name: 'list_dir', ok: result.ok, output: result.output });

    const directoryName = path.basename(args.path) || args.path;
    const entries = result.ok
      ? String(result.output || '')
          .split(/\r?\n/)
          .slice(1)
          .map((line) =>
            line
              .replace(/^\[(?:DIR|FILE)\]\s*/, '')
              .replace(/\s+\(\d+(?:\.\d+)?\s(?:B|KB|MB|GB)\)$/, '')
          )
          .filter(Boolean)
      : [];
    const content = !result.ok
      ? `Could not list ${directoryName}: ${result.output || 'directory access failed.'}`
      : entries.length
        ? `Top-level entries in ${directoryName}:\n${entries.map((entry) => `- ${entry}`).join('\n')}`
        : `The ${directoryName} folder is empty.`;
    const usage = {
      durationMs: Math.max(1, Date.now() - turnStartedAt),
      // Direct listing answers without the model; report no model, like the
      // other deterministic fast-paths, so usage stays honest.
      model: '',
    };
    session.messages.push({ role: 'assistant', content, usage, createdAt: new Date().toISOString() });
    session.updatedAt = new Date().toISOString();
    if (persistSession) await saveSession(session, paths);
    onEvent?.({ type: 'text_delta', text: content });
    onEvent?.({ type: 'done', status: 'completed', usage });
    return { session, status: 'completed' };
  }

  const activeChatFn = chatFn || resolveProviderChatFn(providerConfig);
  const safetyMode = providerConfig.safetyMode || 'ask';
  // "custom" is usually a server on this Mac, so it keeps the window set in Settings.
  const numCtx =
    provider === 'ollama' || provider === 'custom' ? Number(providerConfig.numCtx) || 8192 : CLOUD_CONTEXT_WINDOW;
  // No requestApproval here: a sub-agent's request would never reach the screen.
  const toolContext = { paths, cwd, session, abortSignal, onEvent, providerConfig, isHeadless, allowAutoRun };
  const tracker = new TurnStruggleTracker();
  const executedToolResults = [];
  const pendingConfigSaves = [];
  let emptyOutputRetried = false;

  /** Text of the reply being written right now, until the finished reply is saved. */
  let writtenText = '';
  const relay = (evt) => {
    if (evt?.type === 'text_delta') writtenText += evt.text || '';
    else if (evt?.type === 'response_reset') writtenText = '';
    onEvent?.(evt);
  };
  /** Keep what the user already saw of a reply that will never be finished. */
  const savePartialReply = () => {
    const content = readablePart(writtenText);
    writtenText = '';
    if (content) session.messages.push({ role: 'assistant', content, stoppedEarly: true, createdAt: new Date().toISOString() });
  };

  const finishCancelledTurn = async () => {
    savePartialReply();
    session.updatedAt = new Date().toISOString();
    if (persistSession) {
      await saveSession(session, paths).catch((saveError) => {
        onEvent?.({
          type: 'warning',
          message: `The cancelled turn could not be saved: ${saveError.message}. Its latest messages may be lost if you close LocalGravity.`,
        });
      });
    }
    await Promise.all(pendingConfigSaves);
    onEvent?.({ type: 'done', status: 'cancelled' });
    return { session, status: 'cancelled' };
  };

  const [skills, knowledgeDocs, memoryDoc, learnedFixesExcerpt] = await Promise.all([
    listSkills(paths),
    listKnowledge(paths),
    readKnowledge('MEMORY', paths),
    loadLearnedFixesExcerpt(paths, provider === 'ollama' ? 500 : 1000),
  ]);

  // The self-learned fixes already have their own place in the prompt.
  const usableSkills = skills.filter((skill) => skill.slug !== AUTO_LEARNED_SKILL);
  const suggestedSkills = selectRelevantSkills(usableSkills, fullUserText);

  const isLocalOllama = provider === 'ollama';
  // A small model rarely opens a skill it is only told about, so the steps of one the user
  // taught go straight into the request. Cloud models can read any skill or note themselves.
  const bestSkill =
    selectRelevantSkills(usableSkills.filter((skill) => !skill.isStarter), fullUserText)[0] || suggestedSkills[0];
  const taughtSkill =
    isLocalOllama && bestSkill && !bestSkill.isStarter ? await readSkill(bestSkill.slug, paths) : null;
  const fact = isLocalOllama ? await recallKnowledge(fullUserText, paths) : null;

  let selectedTools = selectToolsForTurn(TOOL_DEFINITIONS, {
    provider,
    // The skill's own description says what kind of work it is ("from my notes folder").
    userMessage: taughtSkill ? `${fullUserText}\n${bestSkill.description}` : fullUserText,
    sessionMessages: session.messages,
    attachments,
    mode,
  });
  if (isLocalOllama && bestSkill) {
    const offered = new Set(selectedTools.map((tool) => tool.function.name));
    const steps = taughtSkill?.content || '';
    for (const word of steps.match(/\b[a-z]+(?:_[a-z]+)+\b/g) || []) offered.add(word);
    if (steps.length > SKILL_STEPS_CHARS || (!taughtSkill && offered.size > 0)) offered.add('read_skill');
    selectedTools = TOOL_DEFINITIONS.filter((tool) => offered.has(tool.function.name));
  }
  const activeTools = isLocalOllama ? compactToolDefinitions(selectedTools) : selectedTools;
  const answerStyle = providerConfig.answerStyle || 'adaptive';
  const queryProfile = classifyQueryIntent(fullUserText, {
    hasTools: activeTools.length > 0,
    mode,
    answerStyle,
  });
  const effectiveThinking = resolveEffectiveThinking(providerConfig, queryProfile);
  const sampling = selectSamplingOptions({
    intent: queryProfile.intent,
    hasTools: activeTools.length > 0,
  });
  const turnContext = buildTurnContext({
    skill: taughtSkill && { slug: bestSkill.slug, content: taughtSkill.content },
    helper: isLocalOllama && !taughtSkill && selectedTools.length > 0 ? bestSkill : null,
    fact,
    memories: olderMemories(fullUserText, memoryDoc?.content, memoryChars(isLocalOllama)),
    answerGuidance: buildAnswerStyleBlueprint(queryProfile, { answerStyle }),
  });
  const turnUserMessage = session.messages.findLast((message) => message.role === 'user');
  if (taughtSkill) {
    if (turnUserMessage) turnUserMessage.skillUsed = bestSkill.slug;
    onEvent?.({ type: 'skill_used', slug: bestSkill.slug });
  }

  // Catalogues are only worth their tokens when the tool that opens them is on offer.
  const canUse = (name) => !isLocalOllama || activeTools.some((tool) => tool.function.name === name);
  const systemPrompt = buildSystemPrompt({
    skills: canUse('read_skill') ? skills : [],
    suggestedSkills: isLocalOllama ? [] : suggestedSkills,
    knowledgeDocs: canUse('read_knowledge') ? knowledgeDocs : [],
    memoryContent: memoryDoc?.content || '',
    learnedFixesContent: learnedFixesExcerpt,
    // Named only when it is wanted: a small model given this path saves the user's files there.
    repoPath: session.messages.some((m) => m.role === 'user' && OWN_SOURCE_RE.test(m.content)) ? getRepoPath() : '',
    safetyMode,
    isHeadless,
    allowAutoRun,
    compact: isLocalOllama,
    hasTools: activeTools.length > 0,
    mode,
    cwd,
    // Stated only when a time-based tool is on offer, so other chats keep a stable prompt.
    includeClock: activeTools.some((tool) => CLOCK_TOOLS.has(tool?.function?.name)),
  });

  const systemTokens = Math.ceil(systemPrompt.length / 3.5) + 8;
  const toolsTokens = estimateToolsTokens(activeTools);
  // Keep a quarter of the window free for the reply (capped, for large windows).
  const replyRoom = Math.min(4096, Math.floor(numCtx / 4));
  let warnedAboutLongMessage = false;

  const prepareMessages = (sessionMessages, toolTokens) => {
    const modelMessages = buildModelMessages(systemPrompt, sessionMessages, provider);
    if (turnContext) {
      const at = modelMessages.indexOf(turnUserMessage);
      if (at !== -1) modelMessages[at] = { ...turnUserMessage, content: `${turnUserMessage.content}\n\n${turnContext}` };
    }
    // Cloud models have far larger windows than the local setting describes.
    if (!isLocalOllama) return modelMessages;
    const fitted = fitMessagesToBudget(modelMessages, numCtx - toolTokens - replyRoom);
    if (fitted.trimmedUser && !warnedAboutLongMessage) {
      warnedAboutLongMessage = true;
      onEvent?.({
        type: 'warning',
        message: 'Your message is longer than this model can read at once, so its middle was left out. Attach it as a file or send it in parts.',
      });
    }
    return fitted.messages;
  };

  /** At the step limit, spend one tool-free call on telling the user where things stand. */
  const summarizeProgress = async () => {
    const ask = {
      role: 'user',
      content:
        '[Step limit reached] You cannot call any more tools in this turn. In a few short lines, tell the user what is done, what you found, and what is left.',
    };
    try {
      const response = await activeChatFn({
        messages: prepareMessages([...session.messages, ask], 0),
        tools: [],
        signal: abortSignal,
        onEvent: (evt) => {
          if (evt?.type === 'text_delta' || evt?.type === 'response_reset') relay(evt);
        },
      });
      writtenText = '';
      return String(response?.content || '').trim();
    } catch (err) {
      if (abortSignal?.aborted) throw err;
      return '';
    }
  };

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (abortSignal?.aborted) return await finishCancelledTurn();

      const compacted = await compactConversation(session.messages, {
        numCtx,
        overheadTokens: systemTokens + toolsTokens,
        signal: abortSignal,
        summarizeFn: async (transcript) => {
          const sumRes = await activeChatFn({
            messages: [
              { role: 'system', content: 'Summarize this conversation concisely, preserving file paths, decisions, and edited outputs.' },
              { role: 'user', content: transcript },
            ],
            tools: [],
            signal: abortSignal,
          });
          return sumRes.content;
        },
      });

      if (compacted.compacted) {
        session.messages = compacted.messages.filter((m) => m.role !== 'system');
        onEvent?.({
          type: 'compacted',
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
          passes: compacted.passes,
        });
      }

      const modelMessages = prepareMessages(session.messages, toolsTokens);

      onEvent?.({
        type: 'context_stats',
        tokens: estimateMessagesTokens(modelMessages) + toolsTokens,
        numCtx,
      });

      const response = await activeChatFn({
        messages: modelMessages,
        tools: activeTools,
        thinking: effectiveThinking,
        sampling,
        signal: abortSignal,
        onEvent: (evt) => {
          if (evt?.type === 'self_improved' && evt.resolvedModel && persistSession) {
            session.model = evt.resolvedModel;
            pendingConfigSaves.push(
              saveConfig({ model: evt.resolvedModel }, paths).catch(() => {
                onEvent?.({
                  type: 'warning',
                  message: `The resolved model "${evt.resolvedModel}" could not be saved as the default. It may revert next time.`,
                });
              })
            );
          }
          relay(evt);
        },
      });
      writtenText = '';

      const rawToolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
      const normalizedCalls = rawToolCalls.map((tc) => {
        const norm = normalizeToolCall(tc);
        if (norm.repaired) {
          tracker.recordAliasRepair(norm.name, norm.repairNote);
        }
        return norm;
      });

      // Self-healing when model struggles to produce visible output and emits no tool calls
      let finalContent = String(response.content || '').trim();
      if (!finalContent && normalizedCalls.length === 0) {
        if (!emptyOutputRetried && step < maxSteps - 1 && !chatFn) {
          emptyOutputRetried = true;
          tracker.recordEmptyOutputRecovery('Model returned empty content; triggered self-correction step');
          session.messages.push({
            role: 'assistant',
            content: '',
            thinking: response.thinking || '',
            createdAt: new Date().toISOString(),
          });
          session.messages.push({
            role: 'user',
            content:
              '[Self-Correction] Your previous step produced no visible output. Provide the direct final answer to the user now, or call the required tool.',
            isSelfCorrection: true,
            createdAt: new Date().toISOString(),
          });
          continue;
        }

        // Synthesize fallback output from thinking or executed tool results so the user never sees a blank reply
        finalContent = synthesizeFallbackOutput({
          thinking: response.thinking || '',
          toolResults: executedToolResults,
        });
        tracker.recordEmptyOutputRecovery('Synthesized direct output from thinking/tool results');
        if (finalContent) {
          onEvent?.({ type: 'text_delta', text: finalContent });
        }
      }

      // Clean up temporary self-correction prompt from persisted history once resolved
      session.messages = session.messages.filter((m) => !m.isSelfCorrection);

      const assistantEntry = {
        role: 'assistant',
        content: normalizedCalls.length > 0 ? '' : finalContent || response.content || '',
        thinking: response.thinking || '',
        toolCalls: normalizedCalls.length > 0 ? normalizedCalls : undefined,
        truncated: response.truncated && normalizedCalls.length === 0 ? true : undefined,
        createdAt: new Date().toISOString(),
      };
      if (!assistantEntry.toolCalls || assistantEntry.toolCalls.length === 0) {
        assistantEntry.usage = {
          ...(response.usage || {}),
          durationMs: Math.max(1, Date.now() - turnStartedAt),
          model: providerConfig.model || '',
        };
      }
      session.messages.push(assistantEntry);

      if (!assistantEntry.toolCalls || assistantEntry.toolCalls.length === 0) {
        if (tracker.hasStruggles()) {
          const learned = await persistTurnLearnings({ tracker, userMessage, paths }).catch(() => ({
            learnedCount: 0,
            lessons: [],
          }));
          if (learned.lessons.length > 0) {
            onEvent?.({ type: 'self_improved', lessons: learned.lessons });
          }
        }
        session.updatedAt = new Date().toISOString();
        if (persistSession) await saveSession(session, paths);
        await Promise.all(pendingConfigSaves);
        onEvent?.({ type: 'done', status: 'completed', usage: assistantEntry.usage });
        return { session, status: 'completed' };
      }

      const PARALLEL_SAFE_READ_TOOLS = new Set([
        'read_file',
        'list_dir',
        'search_files',
        'spotlight_search',
        'inspect_media',
        'search_web',
        'fetch_url',
        'calculate',
        'system_stats',
        'list_skills',
        'read_skill',
        'list_knowledge',
        'read_knowledge',
        'search_knowledge',
      ]);

      const canRunConcurrently = (call) => {
        if (!call || call.parseError || !PARALLEL_SAFE_READ_TOOLS.has(call.name)) return false;
        const gate = evaluateToolSafety(
          { name: call.name, args: call.arguments || {} },
          {
            safetyMode,
            isHeadless,
            allowAutoRun,
            skillsDir: paths.skillsDir,
            knowledgeDir: paths.knowledgeDir,
            cwd,
            allowedReadCommands: providerConfig.allowedReadCommands || [],
            provider: providerConfig.provider || 'ollama',
          }
        );
        return gate.decision === 'allow';
      };

      const recordCompletedToolCall = (tc, effectiveArgs, result) => {
        const outcome = tracker.recordToolOutcome({
          name: tc.name,
          args: effectiveArgs,
          ok: result.ok,
          output: result.output,
        });

        // A call that Ask mode would stop to confirm is one that changes something.
        if (result.ok && evaluateToolSafety({ name: tc.name, args: effectiveArgs }, { safetyMode: 'ask' }).decision === 'ask') {
          tracker.recordStateChange(tc.name, effectiveArgs);
        }

        const enrichedOutput =
          outcome.failed && outcome.hint
            ? `${result.output}\n\n[Self-Healing Hint] ${outcome.hint}`
            : result.output;

        executedToolResults.push({
          name: tc.name,
          ok: result.ok,
          output: result.output,
        });

        session.messages.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          ok: result.ok,
          content: enrichedOutput,
          images: result.images,
          diff: result.diff,
        });

        onEvent?.({
          type: 'tool_result',
          toolCallId: tc.id,
          name: tc.name,
          ok: result.ok,
          output: enrichedOutput,
          diff: result.diff,
          images: result.images,
        });
      };

      if (normalizedCalls.length > 0 && response.content) {
        onEvent?.({ type: 'response_reset' });
      }

      const calls = assistantEntry.toolCalls;
      for (let callIdx = 0; callIdx < calls.length; callIdx++) {
        if (abortSignal?.aborted) return await finishCancelledTurn();

        // Batch consecutive read-only, non-duplicate, allowed tool calls concurrently via Promise.all
        if (canRunConcurrently(calls[callIdx]) && callIdx + 1 < calls.length && canRunConcurrently(calls[callIdx + 1])) {
          const batch = [];
          while (callIdx < calls.length && canRunConcurrently(calls[callIdx])) {
            const candidate = calls[callIdx];
            const candidateArgs = { ...(candidate.arguments || {}) };
            onEvent?.({ type: 'tool_call', toolCallId: candidate.id, name: candidate.name, arguments: candidateArgs });
            const dupCheck = tracker.checkDuplicateCall(candidate.name, candidateArgs);
            batch.push({ tc: candidate, effectiveArgs: candidateArgs, dupCheck });
            callIdx++;
          }
          callIdx--; // Adjust for outer loop increment

          const batchOutputs = await Promise.all(
            batch.map(async (entry) => {
              if (entry.dupCheck.isDuplicate) {
                return { isDuplicate: true, message: entry.dupCheck.message };
              }
              const result = await executeToolCall(
                { name: entry.tc.name, args: entry.effectiveArgs },
                {
                  ...toolContext,
                  onStdout: (chunk) => onEvent?.({ type: 'tool_output', toolCallId: entry.tc.id, stream: 'stdout', text: chunk }),
                  onStderr: (chunk) => onEvent?.({ type: 'tool_output', toolCallId: entry.tc.id, stream: 'stderr', text: chunk }),
                }
              );
              return { isDuplicate: false, result };
            })
          );

          for (let bIdx = 0; bIdx < batch.length; bIdx++) {
            const { tc: batchTc, effectiveArgs: batchArgs } = batch[bIdx];
            const out = batchOutputs[bIdx];
            if (out.isDuplicate) {
              session.messages.push({
                role: 'tool',
                toolCallId: batchTc.id,
                toolName: batchTc.name,
                ok: false,
                content: out.message,
              });
              onEvent?.({
                type: 'tool_result',
                toolCallId: batchTc.id,
                name: batchTc.name,
                ok: false,
                output: out.message,
              });
            } else {
              recordCompletedToolCall(batchTc, batchArgs, out.result);
            }
          }
          continue;
        }

        const tc = calls[callIdx];
        if (tc.parseError) {
          tracker.recordParseError(tc.name, tc.parseError);
          const errOut = /cut off/i.test(tc.parseError)
            ? `${tc.parseError}. Send a shorter "${tc.name}" call. For a long file, write the first part and add the rest with edit_file.`
            : `Tool call "${tc.name}" failed JSON parsing: ${tc.parseError}. Re-emit valid double-quoted JSON arguments.`;
          session.messages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, ok: false, content: errOut });
          onEvent?.({ type: 'tool_result', toolCallId: tc.id, name: tc.name, ok: false, output: errOut });
          continue;
        }

        let effectiveArgs = { ...(tc.arguments || {}) };
        onEvent?.({ type: 'tool_call', toolCallId: tc.id, name: tc.name, arguments: effectiveArgs });

        // Break infinite duplicate tool call loops within the same turn
        const dupCheck = tracker.checkDuplicateCall(tc.name, effectiveArgs);
        if (dupCheck.isDuplicate) {
          session.messages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            ok: false,
            content: dupCheck.message,
          });
          onEvent?.({
            type: 'tool_result',
            toolCallId: tc.id,
            name: tc.name,
            ok: false,
            output: dupCheck.message,
          });
          continue;
        }

        let gate = evaluateToolSafety(
          { name: tc.name, args: effectiveArgs },
          {
            safetyMode,
            isHeadless,
            allowAutoRun,
            skillsDir: paths.skillsDir,
            knowledgeDir: paths.knowledgeDir,
            cwd,
            allowedReadCommands: providerConfig.allowedReadCommands || [],
            provider: providerConfig.provider || 'ollama',
          }
        );

        let refusal = '';
        while (gate.decision === 'ask' && !refusal) {
          const preview = gate.preview || (await generateToolPreview({ name: tc.name, args: effectiveArgs }, { cwd }));
          onEvent?.({
            type: 'approval_required',
            toolCallId: tc.id,
            name: tc.name,
            arguments: effectiveArgs,
            reason: gate.reason,
            preview,
          });

          const decision = requestApproval
            ? await requestApproval({ toolCallId: tc.id, name: tc.name, arguments: effectiveArgs, reason: gate.reason, preview })
            : { approved: false, reason: 'No interactive approval handler available.' };

          const edited = tc.name === 'run_command' && typeof decision?.editedCommand === 'string' ? decision.editedCommand.trim() : '';
          if (!decision?.approved) {
            refusal = `User denied ${tc.name}: ${decision?.reason || 'Cancelled by user.'}`;
          } else if (edited && edited !== String(effectiveArgs.command).trim()) {
            effectiveArgs = { ...effectiveArgs, command: edited };
            // The user wrote this one, so only what asks even in Auto mode asks again.
            gate = evaluateToolSafety(
              { name: tc.name, args: effectiveArgs },
              { safetyMode: 'auto', isHeadless, allowAutoRun, skillsDir: paths.skillsDir, knowledgeDir: paths.knowledgeDir, cwd }
            );
          } else {
            break;
          }
        }
        if (gate.decision === 'block') refusal = `Blocked by safety policy: ${gate.reason}`;
        if (refusal) {
          session.messages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, ok: false, content: refusal });
          onEvent?.({ type: 'tool_result', toolCallId: tc.id, name: tc.name, ok: false, output: refusal });
          continue;
        }

        const result = await executeToolCall(
          { name: tc.name, args: effectiveArgs },
          {
            ...toolContext,
            onStdout: (chunk) => onEvent?.({ type: 'tool_output', toolCallId: tc.id, stream: 'stdout', text: chunk }),
            onStderr: (chunk) => onEvent?.({ type: 'tool_output', toolCallId: tc.id, stream: 'stderr', text: chunk }),
          }
        );

        recordCompletedToolCall(tc, effectiveArgs, result);
      }

      session.updatedAt = new Date().toISOString();
      if (persistSession) await saveSession(session, paths);
    }

    if (tracker.hasStruggles()) {
      const learned = await persistTurnLearnings({ tracker, userMessage, paths }).catch(() => ({
        learnedCount: 0,
        lessons: [],
      }));
      if (learned.lessons.length > 0) {
        onEvent?.({ type: 'self_improved', lessons: learned.lessons });
      }
    }

    const progress = await summarizeProgress();
    const maxStepsMsg = `I stopped at the step limit (${maxSteps}) for one turn. Say "continue" and I will carry on.`;
    session.messages.push({ role: 'assistant', content: progress ? `${progress}\n\n${maxStepsMsg}` : maxStepsMsg, stoppedEarly: true, createdAt: new Date().toISOString() });
    if (persistSession) await saveSession(session, paths);
    await Promise.all(pendingConfigSaves);
    onEvent?.({ type: 'text_delta', text: `\n\n${maxStepsMsg}` });
    onEvent?.({ type: 'done', status: 'completed' });
    return { session, status: 'completed' };
  } catch (err) {
    if (abortSignal?.aborted || err.name === 'AbortError') {
      return await finishCancelledTurn();
    }
    tracker.struggles.push({
      type: 'turn_error',
      toolName: 'agent_turn',
      lesson: `Runtime error "${err.message}": verify model availability and tool arguments before execution.`,
    });
    await persistTurnLearnings({ tracker, userMessage, paths }).catch(() => {});
    savePartialReply();
    session.messages.push({
      role: 'assistant',
      content: `> Error: ${err.message}`,
      isError: true,
      createdAt: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
    let persistenceError = null;
    if (persistSession) {
      await saveSession(session, paths).catch((saveError) => {
        persistenceError = saveError;
      });
    }
    onEvent?.({ type: 'error', message: err.message });
    if (persistenceError) {
      onEvent?.({
        type: 'warning',
        message: `The failed turn could not be saved: ${persistenceError.message}. Its latest messages may be lost if you close LocalGravity.`,
      });
    }
    return { session, status: 'error', error: err.message };
  }
}
