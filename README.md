<div align="center">

# LocalGravity

**A native macOS AI command center for local Ollama and cloud models — zero npm dependencies.**

[![CI](https://github.com/Thush099/LocalGravity/actions/workflows/ci.yml/badge.svg)](https://github.com/Thush099/LocalGravity/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![macOS 14+](https://img.shields.io/badge/macOS-14%2B-111827?logo=apple&logoColor=white)](#quick-start)
[![Apple Silicon](https://img.shields.io/badge/Apple%20Silicon-arm64-111827)](#quick-start)
[![Dependencies: 0](https://img.shields.io/badge/npm%20dependencies-0-10b981)](#architecture)

</div>

LocalGravity combines a compiled Swift `WKWebView` macOS shell with a dependency-free Node.js agent runtime. Run privately offline with [Ollama](https://ollama.com) or connect OpenRouter, Groq, Google Gemini, Anthropic Claude, OpenAI, or any OpenAI-compatible API. Beyond multi-turn coding and file work, it gives you a live Apple Silicon telemetry dashboard with SVG graphs (byte counters render every unit, B→GB, so a fresh restart's small network totals read as `500 B`, never a misleading `0 MB`), **50 native Mac and web tools** (Spotlight search, screen capture, Apple Notes, live web search, shell, ffmpeg/ImageMagick media inspection, timetable CRUD, parallel agent swarming), **30 starter skills**, persistent memory, and scheduled `launchd` background jobs.

<p align="center">
  <img src="docs/screenshots/dashboard.png" alt="LocalGravity dashboard with the daily briefing, today's agenda, network use per app and live CPU, memory, GPU and storage" width="100%" />
</p>

---

## Why LocalGravity?

Most AI tools force a compromise: browser chats are siloed from your Mac and charge monthly fees, while terminal-only CLIs hide visuals, file diffs, and system telemetry. LocalGravity closes that gap cleanly:

| Capability | Browser AI Chat | Terminal CLI | LocalGravity |
| --- | --- | --- | --- |
| **Zero-subscription local models** | No | Sometimes | **Yes** (Ollama tuned for 16 GB Apple Silicon + 1-click RAM unload) |
| **Live split-pane Artifact Canvas** | Cloud-only | None | **Side-by-side HTML/SVG preview in an isolated sandbox + Save/Copy** |
| **Native Mac control (50 tools)** | None | Shell only | **Per-chat project folders, Spotlight, Notes, Clipboard, Screenshots, Shortcuts, Web** |
| **Full conversation control & modes** | Varies | Rare | **Inline Edit & re-run, Branch, Pin/Rename, Engineer/Researcher/Writer/Mac Ops modes** |
| **Live hardware & schedule visibility** | None | None | **Real-time SVG CPU/RAM/GPU graphs, Memory donut & Timetable** |
| **Voice, LaTeX & persistent skills** | Paid / online | Flags only | **Offline macOS Read Aloud, zero-dep LaTeX math, callouts, 30+ `SKILL.md` & `LEARNED_FIXES.md`** |

---

## Interface tour

<table>
  <tr>
    <td width="50%">
      <strong>Command Center Welcome</strong><br />
      <sub>Categorized task starters, Agent Modes (<code>Auto</code>, <code>Engineer</code>, <code>Researcher</code>, <code>Writer</code>, <code>Mac Ops</code>), project workspace folder picker, microphone dictation, and <code>/</code> slash command autocomplete.</sub>
      <br /><br />
      <img src="docs/screenshots/agent-welcome.png" alt="LocalGravity Command Center Welcome" width="100%" />
    </td>
    <td width="50%">
      <strong>Editorial Agent Workspace</strong><br />
      <sub>Pinned/Recent sidebar groups, live task plans, one-line step summaries that keep failures visible, notes that say which skill was used and what was remembered, a chain-of-thought debug tree explorer, GitHub callouts, zero-dependency LaTeX math, GFM tables, and inline Edit/Regenerate/Branch/Read Aloud actions.</sub>
      <br /><br />
      <img src="docs/screenshots/agent-workspace.png" alt="LocalGravity Agent Workspace" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Live Split-Pane Artifact Canvas</strong><br />
      <sub>Preview HTML/SVG widgets side-by-side in a sandboxed iframe (<code>sandbox="allow-scripts"</code> with isolated origin), toggle to highlighted Code view, Copy, or Save via native macOS dialog.</sub>
      <br /><br />
      <img src="docs/screenshots/artifact-canvas.png" alt="LocalGravity Split-Pane Artifact Canvas" width="100%" />
    </td>
    <td width="50%">
      <strong>System Monitor &amp; Live SVG Graphs</strong><br />
      <sub>60-sample CPU/Memory/GPU telemetry curve with filter tabs, Unified Memory composition donut, swap &amp; Ollama VRAM monitor, and CPU/Memory process sort.</sub>
      <br /><br />
      <img src="docs/screenshots/system-monitor.png" alt="LocalGravity System Monitor with Telemetry Chart and Memory Donut" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Timetable &amp; Focus Analytics</strong><br />
      <sub>Weekly focus-hour SVG distribution bar chart, recurring weekly blocks, one-off dated reminders, and 5-minute macOS notifications.</sub>
      <br /><br />
      <img src="docs/screenshots/timetable.png" alt="LocalGravity Timetable and Weekly Focus Allocation Chart" width="100%" />
    </td>
    <td width="50%">
      <strong>Skills &amp; Knowledge Base</strong><br />
      <sub>30 starter <code>SKILL.md</code> playbooks, local library browser, GitHub URL import/refresh, self-learned mistake rules (<code>LEARNED_FIXES.md</code>), persistent <code>MEMORY.md</code>, and six themes (Graphite Dark, Paper Light, Nordic Frost, Solarized Dark, Synthwave Night, Monokai Classic) picked from a one-click theme menu.</sub>
      <br /><br />
      <img src="docs/screenshots/skills-knowledge.png" alt="LocalGravity Skills and Knowledge" width="100%" />
    </td>
  </tr>
</table>

---

## Quick start

Requirements: Apple Silicon Mac on macOS 14+, Node.js 22+, and Xcode Command Line Tools (`swiftc`). No `npm install` step is needed.

```bash
git clone https://github.com/Thush099/LocalGravity.git
cd LocalGravity
npm run check
npm run build:app
```

`npm run build:app` compiles the Swift host, bundles the backend and UI, applies ad-hoc code signing, and installs `/Applications/LocalGravity.app` (or `build/LocalGravity.app` if `/Applications` is not writable). The new version replaces the old one only once it is complete, so a failed build leaves your app as it was. Open LocalGravity from Spotlight or Launchpad.

For local inference and optional media tools:

```bash
brew install ollama ffmpeg imagemagick
ollama serve
ollama pull qwen3.5:4b   # Fast daily driver on 16 GB Macs (~3 GB RAM)
# or: ollama pull qwen3.5:9b   # Stronger local reasoning (~7.6 GB),
#                             # noticeably slower on busy 16 GB Macs
```

Cloud provider keys can be added or cleared in **Models & Settings** (`⌘K` -> Settings) and are stored locally in `~/.localgravity/config.json` with `0600` permissions. Before replacing a config containing malformed JSON or invalid UTF-8, LocalGravity preserves its original bytes in a mode-`0600` `config.json.corrupt-*` recovery file beside it. If the config cannot be read or the recovery copy cannot be created and secured, the settings save is aborted.

---

## Key capabilities

### Engine & Performance on 16 GB Macs
- **Turn-0 local overhead under 1,200 tokens:** Intent-aware tool routing (`backend/agent/tool-selector.mjs`) sends local Ollama models no tools at all for plain conversation, a minimal file/task core for everyday requests ("What is in this folder?", "Read the README", "Fix this"), and domain tool groups only when the request calls for them (or when you select `Engineer`, `Researcher`, `Writer`, or `Mac Ops`). The skill catalog is listed name-only in compact mode, keeping Turn-0 overhead under 1,200 tokens even with all 30 starter skills installed.
- **Zero mid-turn `terminated` timeouts:** Local Ollama streams over a dedicated `node:http` socket (`setTimeout(0)`, `TCP_NODELAY`) rather than hitting `undici`'s 5-minute cutoff, paired with 15-second SSE keepalives and automatic retry on transient local disconnects.
- **Warm-on-focus model readiness:** Focusing the composer quietly pre-loads the configured Ollama model (`keep_alive: 15m`, bounded to a 180 s timeout) so the first reply skips the cold model load. Concurrent requests coalesce into one warm-up, model switches and explicit unloads cancel stale ones, chat never blocks on a failed warm-up, and the live status shows **Warming up model** while the load is in flight (`POST /api/models/ollama/warm`, `GET /api/models/ollama/warm/status`).
- **Model picker filter:** The model switcher popover has a filter box — type to jump to a model by name instead of scrolling a long list (an empty result says "No models match"). Opening it focuses the filter and scrolls the current model into view, `↵` confirms the current model while the box is blank and picks the top match once you have typed, and `Home`/`End` jump the row focus to the ends of the list.
- **One-click GPU RAM recovery:** Both the Dashboard and System Monitor show resident Ollama GPU memory and swap pressure, with an **Unload model (Free RAM)** action (`keep_alive: 0`) that frees unified memory immediately.
- **Adaptive frontier-style answers & Smart Think:** Every turn classifies the prompt (`backend/agent/query-intelligence.mjs`) into `quick_fact`, `how_to_explain`, `comparison`, `code_engineering`, or `troubleshooting`, injecting a compact **Answer Style Blueprint** into the turn context (direct bottom-line lead, zero filler openers, Markdown comparison tables, complete runnable fenced code, `> [!TIP]`/`> [!WARNING]` callouts) and dynamically tuning Ollama sampling parameters (`temperature`, `top_p`, `repeat_penalty`). Cycle **Deep Think: Off / Auto / On** directly in the header — **Auto (Smart Think)** turns on reasoning only for complex multi-step, debugging, architecture, or comparison questions (with extended thinking forwarded to Claude and `reasoning_effort: 'high'` for OpenAI `o1`/`o3`/`o4` models) — and switch **Style: Adaptive / Detailed / Concise** right in the composer. Track exact context window usage across the `8K` / `16K` / `32K` budget with automatic compaction at 70% that repeats until the conversation fits (compact-until-under-budget in `backend/agent/compactor.mjs`): a second pass folds the first summary and the older tail into one, so a huge mid-history tool output can never leave the context over budget. Every pass must strictly shrink the context — a summarizer that returns more than it folds is replaced by a bounded excerpt — and the freshest exchange always survives untouched. The context meter reports what compaction actually bought you — a **compaction-savings line** (*compacted 2×, saved 3.1k tokens*) under the meter, fed from each `compacted` event's `passes`/`tokensBefore`/`tokensAfter`, that accumulates across a session (manual **Compact** included) and hides itself whenever a pass freed nothing. Hover the line to see the raw breakdown (passes and the token count before → after).
- **Bounded tool outputs in context:** Every tool result sent back to the model is capped (`capToolOutput` in `backend/agent/loop.mjs`) — the most recent few keep a generous head *and* tail so results at the end survive, while older ones are cut to a short head, so one giant file dump, docker log, or git diff can never blow the context window mid-turn. For local models the whole request is then fitted to the context window (`fitMessagesToBudget`): older tool output shrinks first, your request is always kept, and the saved chat is never altered.
- **Honest endings:** A reply that runs out of room is marked as cut off and offers `Continue`, a tool call that was cut off is refused instead of half-run, and a turn that reaches its step limit ends with a summary of what is done and what is left.
- **Smaller-model suggestion:** When memory is tight and a clearly smaller model is installed, the dashboard offers to switch to it. It never switches by itself.

### Teaching It Your Way
LocalGravity does not retrain the model. It learns by keeping what you teach it as plain files in `~/.localgravity/` and handing the model the right piece at the right moment.

- **Skills:** Write down how you want a job done, once. When a later request matches, by its everyday wording, plurals, British spelling or a small typo, the steps are sent to the local model with that request and the tools they name are offered.
- **Memory:** "Remember that…", "always…" and "call me…" add one fact to `MEMORY.md` without touching the others. "Forget that…" and "that's wrong…" remove or replace just that one.
- **Knowledge:** Notes you save are looked up on your Mac, and the best-matching passage is included when a question is about them. A cloud model only sees a note if it opens it with a tool.
- **Lessons:** What fixed a failed step is kept in `LEARNED_FIXES.md`. Rules you teach come first and are never pushed out by automatic ones. Common kinds of keys and passwords are removed before a lesson is saved.
- **Imports:** Skills written for other tools are read as they are, and an import never replaces a skill you already have.

### Split-Pane Artifact Canvas, Workspaces & Chat UX
- **Live Split-Pane Artifact Canvas:** Any HTML or SVG block renders live next to the conversation inside `/preview-sandbox/:id` with an isolated `<iframe sandbox="allow-scripts">` origin and zero parent DOM or API access. Switch between Preview and syntax-highlighted Code views, browse multiple artifacts from a single chat, copy source, or export to disk via macOS Save panel.
- **Per-Chat Project Folders & Conversation Control:** Pick any local directory from the workspace header (`NSOpenPanel` in the Mac app) to scope tools cleanly to that repository. Inline **Edit & re-run** truncates and replays from that prompt, **Regenerate** reruns clean from the previous turn, **Branch** forks the conversation into a separate session up to any message, and sidebar **Pin / Rename** keeps key threads at the top.
- **Workspace Tabs:** Every folder you pick is remembered as a tab under the workspace header — click one to retarget the current chat's project folder in a single click instead of walking the folder picker again, and the active folder stays highlighted. Tabs persist across launches (up to eight, most recent first) and closing a tab only forgets the shortcut, never the folder.
- **Agent Modes, Scientific Markdown, Collapsible Sections, Dictation & Offline Voice:** Tailor behavior per chat (`Auto`, `Engineer`, `Researcher`, `Writer`, `Mac Ops`); render `$$...$$` display math, inline `$...$` formulas (without misfiring on prices like `$149.00`), `***bold italic***`, boundary-safe `_italic_`, GitHub `[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` callouts (including bullet lists), XSS-safe collapsible `+++` / `<details>` blocks, expanded TS/Rust/Go/Swift/SQL code highlighting with line counts, context-aware follow-up chips, and `Reasoned` badges on turns that used thinking; dictate prompts from the microphone; or listen to replies offline via macOS `say` (`Read aloud` / `Stop reading`).
- **In-Conversation Find & Jump (`⌘F`):** Search inside any active conversation with match counts (`1 / 4`), Previous/Next jump navigation, active row highlighting, and `Esc` to return to the composer. Also see live draft token estimates inside the composer on longer prompts and capability tags across installed local models (`deepseek-r1:8b` preset included).
- **Chain-of-Thought Debug Tree Explorer:** Every completed turn can be opened as an expandable tree — plan steps, reasoning, each tool call with its arguments, result, diff, and approval state, then the answer — via `More` → `Debug tree` under a reply, with status badges and bounded excerpts at every node. `Explore in canvas` mirrors the same tree into the isolated Artifact Canvas full-screen for debugging long multi-step runs.
- **Multi-agent delegation, parallel swarm & verification:** `delegate_task` offloads a sub-task to a fresh sub-agent with its own context, `swarm_tasks` fans out 2–4 independent sub-agents in parallel (bounded to 2 concurrent on local Ollama to protect 16 GB unified RAM, 4 on cloud) into one structured Markdown report, and `verify_task` cross-checks a proposed answer with 2–3 independent verifier sub-agents running **in parallel**. Each verifier must end with a machine-readable verdict, and the tool aggregates them into one honest overall call — CONFIRMED only on unanimous agreement, DISPUTED when verifiers contradict each other — with the per-verifier tally shown instead of trusting a single model answer. Every run's verdict is kept in a session-scoped history, so a repeat check of the same task also reports the earlier verdicts — headed by the trend versus the earliest one (*improving*, *regressing*, or *stable*) — so you can see at a glance how the call has evolved instead of re-reading a blank slate. The same history is surfaced in the session header as a tappable **Verifications** chip (once any run has been recorded) that opens the per-run list — each run's overall verdict, verifier tally, timestamp, and trend versus the previous check of that task — without re-running anything.
- **50 Built-In Mac & Web Tools:** Files (`list_dir`, `read_file`, `write_file`, `edit_file`, `move_file`, `undo_file_moves`, `search_files`, `spotlight_search`, `run_command` — file moves are journaled and reversible, with a read-only `organize_plan` preview first that sorts loose files by filename and content into folders like Screenshots, Installers, Fonts, and Logs — not just by extension), web & knowledge (`search_web`, `fetch_url`, `open_url`, `MEMORY.md` & Knowledge CRUD), multi-agent (`delegate_task`, `verify_task`, `swarm_tasks`), media & screen (`take_screenshot`, `inspect_media`, `download_media`), developer (`git_op`, `sqlite_query`, `docker_op`), and macOS automation (`manage_notes`, clipboard, notifications, apps, Shortcuts, AppleScript, reminders, calculator, plan updates, system stats, network usage, speed test, daily briefing, and timetable CRUD).

### Security & Runtime Hardening
- **Authenticated loopback API:** Fresh 32-byte per-launch `X-Auth-Token` bound strictly to `127.0.0.1` on a free port (also required on `/api/artifacts/stage`, `/api/chat/speak`, and session mutations).
- **Isolated Artifact Sandbox & CSRF defenses:** Mutating routes reject foreign `Origin` headers. The main UI enforces strict `script-src 'self'; frame-src 'self'` CSP, while `/preview-sandbox/:id` enforces `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self'` so previewed widgets cannot read parent state or local endpoints.
- **Unified SSRF & redirect protection (`backend/net-guard.mjs`):** Blocks loopback, RFC1918, CGNAT, link-local/cloud metadata (`169.254.169.254`), `.local`/`.internal`, and IPv6 private/IPv4-mapped hosts; resolves each hostname first so public-looking names that point at private addresses (`localtest.me`, `127.0.0.1.nip.io`) are refused before connecting; and validates every `3xx` redirect hop manually across `search_web`, `fetch_url`, skill URL imports, and knowledge URL imports.
- **Approval gate & child supervision:** **Ask** mode pauses anything that changes your Mac for approval, with an editable preview; commands that only read run straight away. **Auto** mode stops asking, except for files that can hold keys or passwords, databases of other apps, startup files, deletes with an unclear target, and tasks sent to a service the chat does not use. Deleting your home folder, one of its main folders, a disk or part of macOS is refused in every mode. Scheduled runs only read, unless you allow more for that schedule. Swift supervises the Node server via `stdin` pipe + `LOCALGRAVITY_PARENT_PID` and cleans up any active `/usr/bin/say` child on exit.
- **Shell-free tool arguments:** every tool that runs an external program (`git`, `docker`, `sqlite3`, ffmpeg/ImageMagick, AppleScript) passes its arguments as an argv array with `execFile` — never a interpolated command string — so a path, commit message, container id, or SQL query containing shell metacharacters stays literal text and can never be executed as commands.
- **Stalled-stream watchdog:** local Ollama streams run with zero socket timeouts so heavy prefill is never killed. A separate idle guard stops the turn with a clear message if the model sends **no bytes for 3 minutes** (out of memory, wedged runner) instead of leaving the UI spinning forever — and cloud provider streams now get the same guard, so a silently cut connection can't hang a turn either. Override with `LOCALGRAVITY_STREAM_IDLE_MS` on slower machines.
- **Resilient provider transport:** Cloud provider calls retry transient failures once with `Retry-After` respected — not just `429`/`5xx` responses but network-level drops (reset socket, refused connection, DNS blips). A user's own abort is never retried, so cancellation stays instant.
- **Provider fallback chain:** configure `fallbackProviders` and a turn whose primary model errors fails over to the next provider instead of dying with the first provider's error. A user abort never fails over — cancelling stays instant and final.

---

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

---

## Architecture

```text
┌──────────────────────────────────────────────────────────────────┐
│  /Applications/LocalGravity.app  (Swift 6 / AppKit / WKWebView)  │
│  • Obsidian canvas (zero white launch flash)                     │
│  • Native Finder drag-and-drop, NSOpenPanel, NSSavePanel export  │
│  • 32-byte per-launch X-Auth-Token + stdin/PID child supervision │
└───────────────────────────────┬──────────────────────────────────┘
                                │ http://127.0.0.1:<ephemeral> (HTTP + SSE)
┌───────────────────────────────▼──────────────────────────────────┐
│  Node.js 22+ Agent Runtime  (Zero external npm dependencies)     │
│  ├── backend/server.mjs          (Auth HTTP/SSE + 60pt telemetry)│
│  ├── backend/cli-run.mjs         (Headless launchd runner)       │
│  ├── backend/net-guard.mjs       (SSRF + redirect-hop validator) │
│  ├── backend/system-monitor.mjs  (CPU, RAM, swap, GPU, procs)    │
│  ├── backend/schedule.mjs        (Weekly + one-off timetable)    │
│  ├── backend/agent/              (ReAct loop, tool-selector,     │
│  │                                prompt builder, compactor)     │
│  ├── backend/providers/          (Ollama stream, OpenAI, Claude) │
│  ├── backend/tools/              (50 tools + safety policies)    │
│  ├── backend/skills-engine.mjs   (30 starter SKILL.md + imports) │
│  └── backend/knowledge-engine.mjs(MEMORY.md + docs search)       │
└───────────────────────────────┬──────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────┐
        ▼                       ▼                       ▼
  Ollama (Local)         macOS System & CLI       Cloud Providers
  qwen3.5:4b / 9b        mdfind, screencapture,   OpenRouter, Groq,
  gemma4, etc.           osascript, shortcuts     Gemini, Claude, OpenAI
```

---

## Checks and CI

Run the full local check suite (unit/integration tests, JavaScript syntax checks, and shell syntax checks):

```bash
npm run check
```

Every push and pull request runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on `macos-latest`, verifying both `npm run check` and a complete native Swift `.app` bundle build (`plutil -lint` + `codesign --verify --deep --strict`).

### Benchmarks and stress tests

`npm run bench` runs the deterministic on-device benchmark suite ([`scripts/bench.mjs`](scripts/bench.mjs)) and reports token efficiency (full vs compact tool schemas, context-compaction savings) and pipeline latency (tool selection and compaction on realistic workloads). Model inference latency is tracked live in the app via model-speed telemetry instead. The same measurements double as stress/regression tests in [`test/stress.test.mjs`](test/stress.test.mjs) — compaction of huge sessions, tool selection across 500+ prompt runs, schema compaction fidelity, and repeated tool-using agent-loop turns — so `npm test` guards them on every run.

### Quality check

`npm run eval` gives your local model small everyday tasks (create a file, fix a bug, sort a folder, read long files) and checks the result, not the wording ([`scripts/eval.mjs`](scripts/eval.mjs)). Tasks run in temporary folders, and changes anywhere else are refused. The default is three quick tasks. Run everything with `npm run eval -- --tasks all --timeout 180`, or compare models with `--model qwen3.5:4b`. It needs Ollama, so it is separate from `npm test`.

---

## Clean uninstall

All runtime data stays strictly inside `/Applications/LocalGravity.app`, `~/.localgravity/`, and `~/Library/LaunchAgents/com.localgravity.*.plist`.

```bash
bash scripts/uninstall.sh
```

Pass `--purge-models` to also remove downloaded local models and optional Homebrew tools.

---

## License

[MIT](LICENSE)
