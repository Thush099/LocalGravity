# LocalGravity

A macOS app that runs an AI agent on your own machine, with 50 tools for files, the shell, the web and your Mac. It works offline with [Ollama](https://ollama.com), or with a cloud model if you add a key.

[![CI](https://github.com/Thush099/LocalGravity/actions/workflows/ci.yml/badge.svg)](https://github.com/Thush099/LocalGravity/actions/workflows/ci.yml)
[![macOS 14+](https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-111827?logo=apple&logoColor=white)](#quick-start)
[![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-10b981)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/screenshots/dashboard.png" alt="LocalGravity dashboard with a daily briefing, today's agenda, network use per app and live CPU, memory, GPU and storage" width="100%" />

## Why

Browser chats cannot touch your files, and terminal agents hide diffs, previews and what your machine is doing. LocalGravity puts the agent in a native window next to the things it works on. It is built for a 16 GB Mac running a small local model, where every prompt token costs time, so much of the engineering goes into sending the model less.

## What it looks like

| | |
| --- | --- |
| ![Agent workspace showing a finished report, the skill it used and the fact it remembered](docs/screenshots/agent-workspace.png) | ![Artifact canvas previewing a generated HTML chart beside the conversation](docs/screenshots/artifact-canvas.png) |
| **Agent.** Each reply shows its steps, which skill it used and what it remembered. | **Canvas.** HTML and SVG the model writes runs beside the chat in an isolated sandbox. |
| ![System monitor with a CPU, memory and GPU chart and a unified memory donut](docs/screenshots/system-monitor.png) | ![Skills and knowledge view](docs/screenshots/skills-knowledge.png) |
| **System Monitor.** Live CPU, GPU, memory and swap, plus one click to unload a model. | **Skills.** Plain `SKILL.md` playbooks: 30 included, and you can write or import more. |

More: [task starters](docs/screenshots/agent-welcome.png) and the [timetable](docs/screenshots/timetable.png).

## Quick start

You need an Apple Silicon Mac on macOS 14+, Node.js 22+ and the Xcode Command Line Tools. There is no `npm install` step.

```bash
git clone https://github.com/Thush099/LocalGravity.git
cd LocalGravity
npm run check       # tests and syntax checks
npm run build:app   # builds and installs /Applications/LocalGravity.app
```

For local models:

```bash
brew install ollama ffmpeg imagemagick   # the last two are for media tools
ollama serve
ollama pull qwen3.5:4b                   # qwen3.5:9b is stronger and slower
```

For cloud models, add a key in **Models & Settings** (`⌘,`). OpenRouter, Groq, Gemini, Claude, OpenAI and any OpenAI-compatible endpoint work.

## What it does

- **Works on your files:** reads, edits and searches a project folder you pick per chat. File moves are journaled, so they can be undone.
- **Drives your Mac:** Spotlight, Notes, clipboard, screenshots, Shortcuts, AppleScript, reminders and a timetable.
- **Asks first:** in Ask mode, anything that changes your Mac waits for approval with an editable preview.
- **Learns in plain text:** "remember that..." adds one line to `MEMORY.md`, and fixes for failed steps go to `LEARNED_FIXES.md`. The model is never retrained.
- **Splits up work:** runs 2 to 4 sub-agents in parallel, or has several check one answer and reports where they disagree.
- **Runs on a schedule:** background jobs through `launchd`, read-only unless you allow more.

The [feature reference](docs/features.md) covers all of it, including keyboard shortcuts.

## How it works

```mermaid
flowchart TD
    Host["Swift app: window, file dialogs, drag and drop"] -->|"127.0.0.1, per-launch token"| Server["Node.js server: HTTP and event stream"]
    Server --> Loop["Agent loop"]
    Loop --> Select["Tool selector: picks a few of 50 tools"]
    Select --> Model["Ollama or cloud model"]
    Model -->|"tool call"| Gate["Safety policy and approval"]
    Gate --> Tools["Files, shell, web, macOS"]
    Tools -->|"capped output"| Loop
```

- **Local models see only the tools a request needs.** All 50 tools cost about 5,900 estimated tokens of schema. Picking by intent brings the whole starting prompt to about 220 tokens for plain chat and at most about 1,610 across the [benchmark prompts](scripts/bench.mjs).
- **Long chats are compacted until they fit.** At 70% of the context window, older turns are summarised, repeatedly if needed. Every pass must shrink the context, and the newest exchange is never touched.
- **Model output is untrusted.** Previews run in a sandboxed frame with no access to the app or its API. Web fetches resolve each hostname and re-check every redirect, so a page cannot steer the agent to your local network.
- **Tools mostly skip the shell.** Git, Docker, SQLite and media tools receive argument arrays, so a file name cannot become a command. `run_command` does use a shell, which is why it goes through the approval policy.
- **No runtime dependencies.** The backend uses Node built-ins and the UI is plain JavaScript, which leaves nothing third-party to audit inside an app that can run commands.

The [security model](docs/security.md) lists the boundaries in full.

## Limitations

- Apple Silicon and macOS only. You build the app yourself.
- Small local models make mistakes on long, multi-step tasks. `npm run eval` measures yours on everyday jobs.
- Auto mode stops asking before most changes. Ask mode is the safer choice.
- With a cloud model, your messages and tool results go to that provider.

## Development

```bash
npm test        # Node's built-in test runner
npm run check   # tests plus syntax checks
npm run bench   # token and latency benchmarks, no model needed
npm run eval    # everyday tasks against your local model, needs Ollama
```

See [development notes](docs/development.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

To remove the app and its data, run `bash scripts/uninstall.sh`. This deletes `~/.localgravity`, including your skills and memory. Adding `--purge-models` also uninstalls Ollama and ImageMagick, so leave it off if you use them elsewhere.

## License

[MIT](LICENSE)
