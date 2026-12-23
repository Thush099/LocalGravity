# LocalGravity

Native macOS AI app: a Swift `WKWebView` shell (`native/`) around a Node.js agent
runtime (`backend/`) and a plain JavaScript UI (`ui/`). See `README.md` for features.

## Commands

- `npm test`: tests (`node --test test/*.test.mjs`)
- `npm run check`: tests plus JavaScript and shell syntax checks. Run before calling work done.
- `npm start`: run the server from source
- `npm run bench`: benchmarks
- `npm run build:app`: build and install the app. This deletes and replaces
  `/Applications/LocalGravity.app`, so run it only when asked.

CI (`.github/workflows/ci.yml`) runs the checks and a full app build on macOS.

## Rules

- No npm dependencies. Use Node built-ins; Node 22 or later.
- The app targets Apple Silicon and macOS 14 or later. The Swift host builds with
  `swiftc` and `-strict-concurrency=complete`; there is no Xcode project.
- User data lives in `~/.localgravity/`. Tests must not touch it: point
  `LOCALGRAVITY_HOME` at a temporary directory.
- Run external programs with `execFile` and an argument array, never an
  interpolated shell string.
- Fetches of user- or model-supplied URLs go through `backend/net-guard.mjs`,
  including each redirect hop.
- Keep the local server bound to `127.0.0.1` with its auth token and origin checks.

## Code map

- `backend/server.mjs`: HTTP and SSE server
- `backend/agent/`: agent loop, tool selection, prompts, compaction
- `backend/providers/`: Ollama, Anthropic and OpenAI-compatible clients
- `backend/tools/`: tools and safety policies
- `backend/state/`: paths, storage, file move journal
- `ui/app.js`, `ui/lib/`: front end

`graphify-out/graph.json` is a committed code graph; `graphify-out/README.md` explains
how to query and refresh it.
