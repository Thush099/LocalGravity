export const ALLOWED_THINKING_MODES = new Set(['off', 'auto', 'on']);
export const ALLOWED_ANSWER_STYLES = new Set(['adaptive', 'concise', 'detailed']);

const BREVITY_RE =
  /\b(?:in\s+(?:one|two|three|\d+)\s+(?:words?|lines?|sentences?|bullets?)|one-?liner|yes\s+or\s+no|briefly|tl;?dr|short\s+answer|just\s+the\s+(?:answer|number|command|name))\b/i;
const COMPARISON_RE =
  /\b(?:vs\.?|versus|compare|comparison|difference\s+between|pros?\s+and\s+cons?|trade-?offs?|which\s+(?:is|should|one)\s+(?:better|best|i\s+(?:use|pick|choose)))\b/i;
const CODE_ENGINEERING_RE =
  /\b(?:write|implement|refactor|optimize|build|design|debug)\b[\s\S]{0,60}\b(?:function|class|component|hook|algorithm|query|sql|script|endpoint|api|module|test|regex|pipeline)\b|\b(?:time\s+complexity|big[- ]?o|race\s+condition|memory\s+leak|type\s+error|stack\s*trace)\b/i;
const TROUBLESHOOTING_RE =
  /\b(?:why\s+(?:is|does|did|won'?t|can'?t)|not\s+working|crashes?|failing|broken|root\s+cause|diagnos\w+|troubleshoot\w+)\b/i;
const HOW_TO_EXPLAIN_RE =
  /\b(?:how\s+(?:does|do|can|to|would|should)|why\s+(?:do|does|is|are)|explain|walk\s+me\s+through|teach\s+me|break\s+down|architecture\s+of|under\s+the\s+hood|step[- ]by[- ]step|what\s+(?:is|are)\s+(?:the\s+)?(?:concept|principle|mechanism|role|purpose)|what\s+(?:is|are)\s+an?\s+\w+)\b/i;
const DEEP_REASONING_RE =
  /\b(?:prove|derive|equation|integral|probability|optimal|trade-?off|architecture|concurrency|deadlock|root\s+cause|step[- ]by[- ]step|compare\s+and\s+contrast)\b/i;
const ENGINEER_TECH_RE =
  /\b(?:code|bug|error|api|sql|db|database|state|async|type|build|test|deploy|function|class|hook|perf|performance|server|client|memory|cpu|cache|dom|css|html|js|ts|python|rust|go|swift|node|module|script|query|endpoint)\b/i;

/**
 * Classify a user prompt into a lightweight intent and complexity profile so the
 * loop can pick adaptive formatting, thinking depth, and sampling parameters.
 */
export function classifyQueryIntent(
  userMessage,
  { hasTools = false, mode = 'auto', answerStyle = 'adaptive' } = {}
) {
  void hasTools;
  void answerStyle;
  if (typeof userMessage !== 'string') {
    return { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false };
  }
  const text = userMessage.trim();
  if (!text) {
    return { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false };
  }

  if (BREVITY_RE.test(text)) {
    return { intent: 'quick_fact', complexity: 'low', shouldAutoThink: false };
  }

  const words = text.split(/\s+/).filter(Boolean).length;
  const isMultiPart =
    (text.match(/\?/g) || []).length >= 2 || /\n\s*(?:[-*]|\d+\.)\s+/.test(text);

  let intent = 'quick_fact';
  if (COMPARISON_RE.test(text)) {
    intent = 'comparison';
  } else if (
    text.includes('```') ||
    CODE_ENGINEERING_RE.test(text) ||
    (mode === 'engineer' && (words >= 5 || ENGINEER_TECH_RE.test(text)))
  ) {
    intent = 'code_engineering';
  } else if (TROUBLESHOOTING_RE.test(text)) {
    intent = 'troubleshooting';
  } else if (HOW_TO_EXPLAIN_RE.test(text)) {
    intent = 'how_to_explain';
  }

  const qualifiesLength = text.length >= 35 || isMultiPart;
  const shouldAutoThink =
    qualifiesLength &&
    (DEEP_REASONING_RE.test(text) ||
      ((intent === 'comparison' || intent === 'troubleshooting' || intent === 'code_engineering') &&
        words >= 12));

  const complexity = shouldAutoThink ? 'high' : intent === 'quick_fact' ? 'low' : 'medium';
  return { intent, complexity, shouldAutoThink };
}

/**
 * Return a compact per-turn formatting blueprint tailored to the classified intent
 * and selected answer style, or an empty string when zero extra guidance is needed.
 */
export function buildAnswerStyleBlueprint(classification, { answerStyle = 'adaptive' } = {}) {
  if (answerStyle === 'concise') {
    return 'Answer format: Be ultra-concise (1-4 tight lines or bullets). Lead directly with the answer; skip background prose.';
  }
  const intent = classification?.intent || 'quick_fact';
  if (intent === 'quick_fact' && answerStyle !== 'detailed') {
    return '';
  }

  switch (intent) {
    case 'comparison':
      return 'Answer format: Lead with a 1-2 sentence bottom-line recommendation (no filler opener). Follow with a Markdown table (`| Aspect | Option A | Option B |`) comparing key trade-offs, then short **When to pick which** bullets.';
    case 'code_engineering':
      return 'Answer format: State the core approach in 1-2 sentences (no filler). Provide complete, runnable fenced code (```lang) with no TODO placeholders, followed by brief bullets on key edge cases or verification.';
    case 'troubleshooting':
      return 'Answer format: Lead with the most likely root cause in 1-2 sentences. Give numbered **Fix & verify** steps with exact commands or code (inline code / fenced blocks), plus a `> [!TIP]` or `> [!WARNING]` note if there is a common pitfall.';
    case 'how_to_explain':
    default:
      return 'Answer format: Lead directly with the 1-2 sentence core answer (zero throat-clearing). Organize clearly with bold lead-ins or `###` subheadings, concise bullets or numbered steps, a concrete minimal example (or ```lang snippet when technical), and a brief `> [!TIP]` takeaway when helpful.';
  }
}

/**
 * Resolve whether deep thinking should be enabled for the current turn while
 * staying backward compatible with legacy boolean `thinking` config.
 */
export function resolveEffectiveThinking(providerConfig = {}, classification = null) {
  if (providerConfig.thinkingMode === 'on') return true;
  if (providerConfig.thinkingMode === 'off') return false;
  if (providerConfig.thinkingMode === 'auto') return Boolean(classification?.shouldAutoThink);
  return Boolean(providerConfig.thinking);
}

/**
 * Choose Ollama-compatible sampling options suited to tool calling vs explanation.
 */
export function selectSamplingOptions({ intent = 'quick_fact', hasTools = false } = {}) {
  if (hasTools) {
    return { temperature: 0.15, top_p: 0.9, repeat_penalty: 1.05 };
  }
  if (intent === 'code_engineering' || intent === 'troubleshooting') {
    return { temperature: 0.2, top_p: 0.9, repeat_penalty: 1.05 };
  }
  if (intent === 'how_to_explain' || intent === 'comparison') {
    return { temperature: 0.35, top_p: 0.92, repeat_penalty: 1.08 };
  }
  return { temperature: 0.25, top_p: 0.9, repeat_penalty: 1.05 };
}
