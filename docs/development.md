# Development

## Code layout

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

## Checks

```bash
npm run check          # tests, JavaScript syntax, shell syntax
npm run test:coverage  # tests with Node's coverage report
npm ci && npm run lint # ESLint is the only dev dependency
```

Every push and pull request runs [`ci.yml`](../.github/workflows/ci.yml): lint and `npm audit` on Ubuntu, then `npm run check`, coverage and a full native `.app` build on macOS, verified with `plutil -lint` and `codesign --verify --deep --strict`. Dependabot pull requests skip the macOS job.

## App build

`npm run build:app` compiles the Swift host, bundles the backend and UI, signs the app, and installs `/Applications/LocalGravity.app` (or `build/LocalGravity.app` if `/Applications` is not writable). The new version replaces the old one only once it is complete, so a failed build leaves your app as it was.

Signing uses a local identity from `scripts/ensure-signing-identity.sh`, so macOS keeps the folder permissions you granted across rebuilds. Without one, or with `LOCALGRAVITY_ADHOC_SIGNING=1`, it falls back to ad-hoc signing and macOS asks again.

## Benchmarks and stress tests

`npm run bench` runs the deterministic on-device benchmark suite ([`scripts/bench.mjs`](../scripts/bench.mjs)) and reports token efficiency (full vs compact tool schemas, context-compaction savings) and pipeline latency (tool selection and compaction on realistic workloads). Model inference latency is tracked live in the app via model-speed telemetry instead. The same measurements double as stress/regression tests in [`test/stress.test.mjs`](../test/stress.test.mjs) — compaction of huge sessions, tool selection across 500+ prompt runs, schema compaction fidelity, and repeated tool-using agent-loop turns — so `npm test` guards them on every run.

## Model quality check

`npm run eval` gives your local model small everyday tasks (create a file, fix a bug, sort a folder, read long files) and checks the result, not the wording ([`scripts/eval.mjs`](../scripts/eval.mjs)). Tasks run in temporary folders, and changes anywhere else are refused. The default is three quick tasks. Run everything with `npm run eval -- --tasks all --timeout 180`, or compare models with `--model qwen3.5:4b`. It needs Ollama, so it is separate from `npm test`.
