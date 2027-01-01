# Feature reference

The detail behind the [README](../README.md). See also [security](security.md) and [development](development.md).

- [Model runtime](#model-runtime)
- [Provider reliability](#provider-reliability)
- [Teaching it your way](#teaching-it-your-way)
- [Chat, canvas and tools](#chat-canvas-and-tools)
- [Interface](#interface)
- [Keyboard shortcuts](#keyboard-shortcuts)

## Model runtime

- **Small prompts for local models:** Intent-aware tool routing (`backend/agent/tool-selector.mjs`) sends local Ollama models no tools at all for plain conversation, a minimal file/task core for everyday requests ("What is in this folder?", "Read the README", "Fix this"), and domain tool groups only when the request calls for them (or when you select `Engineer`, `Researcher`, `Writer`, or `Mac Ops`). The skill catalog is listed by name only, and only when the skill tools are on offer. Over the prompts in `scripts/bench.mjs`, the estimated system prompt plus tool schemas comes to about 220 tokens for plain chat and 480 to 1,610 for requests that need tools, against about 5,900 for the full tool catalog alone.
- **No five-minute cutoff:** Local Ollama streams over a dedicated `node:http` socket (`setTimeout(0)`, `TCP_NODELAY`) rather than hitting `undici`'s 5-minute cutoff, paired with 15-second SSE keepalives and automatic retry on transient local disconnects.
- **Warm-on-focus model readiness:** Focusing the composer quietly pre-loads the configured Ollama model (`keep_alive: 15m`, bounded to a 180 s timeout) so the first reply skips the cold model load. Concurrent requests coalesce into one warm-up, model switches and explicit unloads cancel stale ones, chat never blocks on a failed warm-up, and the live status shows **Warming up model** while the load is in flight (`POST /api/models/ollama/warm`, `GET /api/models/ollama/warm/status`).
- **Model picker filter:** The model switcher popover has a filter box — type to jump to a model by name instead of scrolling a long list (an empty result says "No models match"). Opening it focuses the filter and scrolls the current model into view, `↵` confirms the current model while the box is blank and picks the top match once you have typed, and `Home`/`End` jump the row focus to the ends of the list.
- **One-click GPU RAM recovery:** Both the Dashboard and System Monitor show resident Ollama GPU memory and swap pressure, with an **Unload model (Free RAM)** action (`keep_alive: 0`) that frees unified memory immediately.
- **Adaptive answers and Smart Think:** Every turn classifies the prompt (`backend/agent/query-intelligence.mjs`) into `quick_fact`, `how_to_explain`, `comparison`, `code_engineering`, or `troubleshooting`, injecting a compact **Answer Style Blueprint** into the turn context (direct bottom-line lead, zero filler openers, Markdown comparison tables, complete runnable fenced code, `> [!TIP]`/`> [!WARNING]` callouts) and dynamically tuning Ollama sampling parameters (`temperature`, `top_p`, `repeat_penalty`). Cycle **Deep Think: Off / Auto / On** directly in the header — **Auto (Smart Think)** turns on reasoning only for complex multi-step, debugging, architecture, or comparison questions (with extended thinking forwarded to Claude and `reasoning_effort: 'high'` for OpenAI `o1`/`o3`/`o4` models) — and switch **Style: Adaptive / Detailed / Concise** right in the composer. Track exact context window usage across the `8K` / `16K` / `32K` budget with automatic compaction at 70% that repeats until the conversation fits (compact-until-under-budget in `backend/agent/compactor.mjs`): a second pass folds the first summary and the older tail into one, so a huge mid-history tool output can never leave the context over budget. Every pass must strictly shrink the context — a summarizer that returns more than it folds is replaced by a bounded excerpt — and the freshest exchange always survives untouched. The context meter reports what compaction actually bought you — a **compaction-savings line** (*compacted 2×, saved 3.1k tokens*) under the meter, fed from each `compacted` event's `passes`/`tokensBefore`/`tokensAfter`, that accumulates across a session (manual **Compact** included) and hides itself whenever a pass freed nothing. Hover the line to see the raw breakdown (passes and the token count before → after).
- **Bounded tool outputs in context:** Every tool result sent back to the model is capped (`capToolOutput` in `backend/agent/loop.mjs`) — the most recent few keep a generous head *and* tail so results at the end survive, while older ones are cut to a short head, so one giant file dump, docker log, or git diff can never blow the context window mid-turn. For local models the whole request is then fitted to the context window (`fitMessagesToBudget`): older tool output shrinks first, your request is always kept, and the saved chat is never altered.
- **Honest endings:** A reply that runs out of room is marked as cut off and offers `Continue`, a tool call that was cut off is refused instead of half-run, and a turn that reaches its step limit ends with a summary of what is done and what is left.
- **Smaller-model suggestion:** When memory is tight and a clearly smaller model is installed, the dashboard offers to switch to it. It never switches by itself.

## Provider reliability

- **Stalled-stream watchdog:** local Ollama streams run with zero socket timeouts so heavy prefill is never killed. A separate idle guard stops the turn with a clear message if the model sends **no bytes for 3 minutes** (out of memory, wedged runner) instead of leaving the UI spinning forever — and cloud provider streams now get the same guard, so a silently cut connection can't hang a turn either. Override with `LOCALGRAVITY_STREAM_IDLE_MS` on slower machines.
- **Resilient provider transport:** Cloud provider calls retry transient failures once with `Retry-After` respected — not just `429`/`5xx` responses but network-level drops (reset socket, refused connection, DNS blips). A user's own abort is never retried, so cancellation stays instant.
- **Provider fallback chain:** configure `fallbackProviders` and a turn whose primary model errors fails over to the next provider instead of dying with the first provider's error. A user abort never fails over — cancelling stays instant and final.

## Teaching it your way

LocalGravity does not retrain the model. It learns by keeping what you teach it as plain files in `~/.localgravity/` and handing the model the right piece at the right moment.

- **Skills:** Write down how you want a job done, once. When a later request matches, by its everyday wording, plurals, British spelling or a small typo, the steps are sent to the local model with that request and the tools they name are offered.
- **Memory:** "Remember that…", "always…" and "call me…" add one fact to `MEMORY.md` without touching the others. "Forget that…" and "that's wrong…" remove or replace just that one.
- **Knowledge:** Notes you save are looked up on your Mac, and the best-matching passage is included when a question is about them. A cloud model only sees a note if it opens it with a tool.
- **Lessons:** What fixed a failed step is kept in `LEARNED_FIXES.md`. Rules you teach come first and are never pushed out by automatic ones. Common kinds of keys and passwords are removed before a lesson is saved.
- **Imports:** Skills written for other tools are read as they are, and an import never replaces a skill you already have.

## Chat, canvas and tools

- **Live Split-Pane Artifact Canvas:** Any HTML or SVG block renders live next to the conversation inside `/preview-sandbox/:id` with an isolated `<iframe sandbox="allow-scripts">` origin and zero parent DOM or API access. Switch between Preview and syntax-highlighted Code views, browse multiple artifacts from a single chat, copy source, or export to disk via macOS Save panel.
- **Per-Chat Project Folders & Conversation Control:** Pick any local directory from the workspace header (`NSOpenPanel` in the Mac app) to scope tools cleanly to that repository. Inline **Edit & re-run** truncates and replays from that prompt, **Regenerate** reruns clean from the previous turn, **Branch** forks the conversation into a separate session up to any message, and sidebar **Pin / Rename** keeps key threads at the top.
- **Workspace Tabs:** Every folder you pick is remembered as a tab under the workspace header — click one to retarget the current chat's project folder in a single click instead of walking the folder picker again, and the active folder stays highlighted. Tabs persist across launches (up to eight, most recent first) and closing a tab only forgets the shortcut, never the folder.
- **Agent Modes, Scientific Markdown, Collapsible Sections, Dictation & Offline Voice:** Tailor behavior per chat (`Auto`, `Engineer`, `Researcher`, `Writer`, `Mac Ops`); render `$$...$$` display math, inline `$...$` formulas (without misfiring on prices like `$149.00`), `***bold italic***`, boundary-safe `_italic_`, GitHub `[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` callouts (including bullet lists), XSS-safe collapsible `+++` / `<details>` blocks, expanded TS/Rust/Go/Swift/SQL code highlighting with line counts, context-aware follow-up chips, and `Reasoned` badges on turns that used thinking; dictate prompts from the microphone; or listen to replies offline via macOS `say` (`Read aloud` / `Stop reading`).
- **In-Conversation Find & Jump (`⌘F`):** Search inside any active conversation with match counts (`1 / 4`), Previous/Next jump navigation, active row highlighting, and `Esc` to return to the composer. Also see live draft token estimates inside the composer on longer prompts and capability tags across installed local models (`deepseek-r1:8b` preset included).
- **Chain-of-Thought Debug Tree Explorer:** Every completed turn can be opened as an expandable tree — plan steps, reasoning, each tool call with its arguments, result, diff, and approval state, then the answer — via `More` → `Debug tree` under a reply, with status badges and bounded excerpts at every node. `Explore in canvas` mirrors the same tree into the isolated Artifact Canvas full-screen for debugging long multi-step runs.
- **Multi-agent delegation, parallel swarm & verification:** `delegate_task` offloads a sub-task to a fresh sub-agent with its own context, `swarm_tasks` fans out 2–4 independent sub-agents in parallel (bounded to 2 concurrent on local Ollama to protect 16 GB unified RAM, 4 on cloud) into one structured Markdown report, and `verify_task` cross-checks a proposed answer with 2–3 independent verifier sub-agents running **in parallel**. Each verifier must end with a machine-readable verdict, and the tool aggregates them into one honest overall call — CONFIRMED only on unanimous agreement, DISPUTED when verifiers contradict each other — with the per-verifier tally shown instead of trusting a single model answer. Every run's verdict is kept in a session-scoped history, so a repeat check of the same task also reports the earlier verdicts — headed by the trend versus the earliest one (*improving*, *regressing*, or *stable*) — so you can see at a glance how the call has evolved instead of re-reading a blank slate. The same history is surfaced in the session header as a tappable **Verifications** chip (once any run has been recorded) that opens the per-run list — each run's overall verdict, verifier tally, timestamp, and trend versus the previous check of that task — without re-running anything.
- **50 Built-In Mac & Web Tools:** Files (`list_dir`, `read_file`, `write_file`, `edit_file`, `move_file`, `undo_file_moves`, `search_files`, `spotlight_search`, `run_command` — file moves are journaled and reversible, with a read-only `organize_plan` preview first that sorts loose files by filename and content into folders like Screenshots, Installers, Fonts, and Logs — not just by extension), web & knowledge (`search_web`, `fetch_url`, `open_url`, `MEMORY.md` & Knowledge CRUD), multi-agent (`delegate_task`, `verify_task`, `swarm_tasks`), media & screen (`take_screenshot`, `inspect_media`, `download_media`), developer (`git_op`, `sqlite_query`, `docker_op`), and macOS automation (`manage_notes`, clipboard, notifications, apps, Shortcuts, AppleScript, reminders, calculator, plan updates, system stats, network usage, speed test, daily briefing, and timetable CRUD).

## Interface

| View | What it holds |
| --- | --- |
| Dashboard | Daily briefing, today's agenda, per-app network use, live CPU, memory, GPU and storage. Byte counters keep their unit from B to GB, so small totals after a restart read as `500 B`, not `0 MB`. |
| Agent | Task starters by category, agent modes, project folder picker, dictation and `/` autocomplete. Replies show live plans, one-line step summaries that keep failures visible, and notes on which skill was used and what was remembered. |
| System Monitor | 60-sample CPU, memory and GPU chart with filters, unified memory donut, swap and Ollama memory, and a process list sorted by CPU or memory. |
| Timetable | Weekly focus-hour chart, recurring weekly blocks, one-off dated reminders and macOS notifications 5 minutes ahead. |
| Skills & Knowledge | 30 starter `SKILL.md` playbooks, local library browser, GitHub URL import and refresh, `LEARNED_FIXES.md` and `MEMORY.md`. |
| Automations | Scheduled `launchd` background jobs. |
| Models & Settings | Providers, keys and local models. |

Six themes: Graphite Dark, Paper Light, Nordic Frost, Solarized Dark, Synthwave Night and Monokai Classic.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘F` | Find in active conversation (Agent view) |
| `⌘K` | Open Command Palette (also in View menu) |
| `⌘N` | Create New Task (also in File menu) |
| `⌘1` – `⌘6`, `⌘,` | Switch views: Dashboard, Agent, System Monitor, Timetable, Skills & Knowledge, Automations, Models & Settings |
| `⌘\` | Toggle collapsible sidebar (floating expand button appears when hidden) |
| `⌘↵` | Send message (or queue follow-up while a run is active) |
| `⌘⇧E` | Export current conversation to Markdown via native Save dialog |
| `/` (in composer) | Open interactive Slash Command & Skill autocomplete menu |
| `⌘/` | Show keyboard shortcuts sheet |
| `Esc` | Close active slash menu, popover (theme / model / verifications), Artifact Canvas, dialog, palette, or overlay — closing a popover returns focus to the button that opened it |
| `↑` / `↓` | Move between the visible items of an open popover (theme / model / verifications), wrapping around and skipping rows a filter hid |
| `Home` / `End` | Jump to the first / last visible item of an open popover (in the model filter box these move the text caret instead) |
| `↵` (in model filter) | Pick the current model while the filter is blank, the top match once you have typed |

Every shortcut above the fixed Esc / palette-navigation keys can be rebound from
**Customize Keyboard Shortcuts** (in the `⌘/` sheet or the command palette) — record a new
combo per action, with macOS-style stealing when it collides, and Reset to defaults.
