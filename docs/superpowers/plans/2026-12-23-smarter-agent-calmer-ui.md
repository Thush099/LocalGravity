# Smarter Agent, Calmer UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Fix the agent defects that make local models look worse than they are, and make the chat and dashboard easier to read.

**Architecture:** Agent fixes stay in the module that owns each behaviour. New UI logic goes in a small DOM-free module so it can be tested with `node --test`.

**Tech Stack:** Node 22+ built-ins, plain JavaScript and CSS.

**Spec:** `docs/superpowers/specs/2026-12-23-smarter-agent-calmer-ui-design.md`

## Global Constraints

- No npm dependencies.
- Tests never touch `~/.localgravity/`.
- External programs run through `execFile` with an argument array.
- `npm run check` passes before the work is called done.
- Every commit is published to GitHub.

## Review Focus

- One user message longer than the whole window: keep its start and end, and warn the user.
- A file whose content looks like JSON, written through a plain-text tool call: stays text.
- A reply cut off inside a tool call: the call is refused, not half-executed.
- A finished turn whose only step failed: the failure is visible without a click.
- A Mac with one installed model: no smaller-model suggestion.

---

### Task 1: Tool choice
**Files:** `backend/agent/tool-selector.mjs`, `test/tool-selector.test.mjs`
**Produces:** `normaliseSpelling(text: string): string`
- [ ] Tests: "What apps are using the most memory right now?" selects `system_stats` and not `save_skill`; "organise my downloads into folders" selects the same tools as "organize …"; "Who won the most recent Formula 1 race?" selects `search_web`; "remember that I prefer dark mode" still selects `save_knowledge`; "what is the capital of france" selects nothing.
- [ ] Implement, run `node --test test/tool-selector.test.mjs`, commit.

### Task 2: Date and time
**Files:** `backend/agent/prompt.mjs`, `backend/agent/loop.mjs`, `test/agent-loop.test.mjs`
**Produces:** `buildSystemPrompt({ …, now?: Date, includeClock?: boolean })`
- [ ] Tests: all three prompt shapes contain the weekday, date and year; the clock appears only with `includeClock`; the loop sets it when `set_reminder` is selected.
- [ ] Implement, test, commit.

### Task 3: Plain-text tool calls and stray thinking
**Files:** `backend/providers/tool-parser.mjs`, `ollama.mjs`, `openai-compat.mjs`, `test/providers.test.mjs`
**Produces:** `extractFallbackToolCalls(text, tools = [])`
- [ ] Tests: Qwen XML inside and outside `<tool_call>`; number, boolean and array values converted by schema; JSON-looking `content` stays a string; missing closing tags tolerated; an unclosed `<think>` and an orphan `</think>` never reach the reply.
- [ ] Implement, test, commit.

### Task 4: Fit long tasks to the window
**Files:** `backend/agent/compactor.mjs`, `backend/agent/loop.mjs`, `test/agent-loop.test.mjs`
**Produces:** `fitMessagesToBudget(messages, budgetTokens): { messages, trimmedTools: number, trimmedUser: boolean }`
- [ ] Tests: six 11,000-character reads fit an 8,192 window with the request intact; newest output keeps more than older output; saved history unchanged; cloud turns untouched; an oversized user message keeps its start and end and emits `warning`.
- [ ] Implement, test, commit.

### Task 5: Cut-off replies and the step limit
**Files:** the three providers, `backend/agent/loop.mjs`, `test/providers.test.mjs`, `test/agent-loop.test.mjs`
**Produces:** provider results and saved assistant messages carry `truncated: true`
- [ ] Tests: `done_reason: "length"`, `finish_reason: "length"` and `stop_reason: "max_tokens"` set it; a cut-off plain-text call gets a `parseError`; at the step limit one tool-free call writes the summary; if that fails the old message is used.
- [ ] Implement, test, commit.

### Task 6: Quality check
**Files:** `scripts/eval.mjs`, `test/eval.test.mjs`, `package.json`, `README.md`
**Produces:** `npm run eval -- [--model NAME] [--tasks a,b] [--timeout SECONDS]`
- [ ] Tests with a scripted model: a correct run passes, a wrong one fails, a write outside the sandbox is denied, temporary folders are removed.
- [ ] Implement, test, commit.

### Task 7: Calmer chat
**Files:** `ui/lib/turn-view.js`, `ui/app.js`, `ui/styles.css`, `test/turn-view.test.mjs`
**Produces:** `summarizeTurnSteps(item)`, `turnStepsLabel(summary)`, `visibleWhenFolded(tool)`, `followupsFor(item)`
- [ ] Tests: "4 steps · 1 failed"; plan steps are not counted twice; failed tools and tools with images stay visible; one copy action only; a cut-off reply offers Continue.
- [ ] Implement, test, look at it in light, dark and narrow windows, commit.

### Task 8: Tidier dashboard
**Files:** `ui/app.js`, `ui/styles.css`, `ui/lib/charts.js`, `test/ui-consistency.test.mjs`
- [ ] Tests: suggestion titles wrap; the donut label fits its ring; no empty bar chart without traffic.
- [ ] Implement, test, look at it, commit.

### Task 9: Smaller-model suggestion
**Files:** `backend/smart-assist.mjs`, `backend/server.mjs`, `ui/app.js`, `test/smart-assist.test.mjs`
**Produces:** `pickLighterModel(models, current)`; suggestion `{ id: 'lighter-model', applyConfig: { model } }`
- [ ] Tests: offered only for local models, under memory pressure, with a clearly smaller installed model.
- [ ] Implement, test, commit.

### Task 10: Ship
- [ ] Bring in the CI signing fix from pull request 21, run `npm run check`, build the app to a temporary folder, run `npm run eval`, open the pull request.
