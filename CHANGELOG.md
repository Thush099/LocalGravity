# Changelog

All notable changes to LocalGravity are documented in this file.

## [Unreleased]

### Fixed
- Asking a local model to summarize or rewrite clipboard text now offers it the clipboard tools. Such requests were treated as pasted prose and sent with no tools at all.
- "The text I copied" and "pasteboard" now also count as the clipboard when no text is pasted.

### Changed
- Shortened the README and moved the detailed reference to `docs/features.md`, `docs/security.md` and `docs/development.md`.

## [1.2.0] - 2026-12-28

### Added
- Lightweight unauthenticated `GET /metrics` (`HEAD /metrics`) runtime metrics endpoint (`uptime_sec`, `memory_rss_bytes`, `heap_used_bytes`, `pid`, `node_version`).
- `.editorconfig` and `.prettierrc.json` formatting conventions.
- Tag-triggered release workflow (`.github/workflows/release.yml`) with macOS app bundle packaging and Docker image verification.
- Dependabot package grouping for `eslint` and `@eslint/*` to prevent peer-dependency split PRs.

### Changed
- Moved `Unit Tests & Coverage` CI job to `ubuntu-latest` for fast, reliable verification on every push.

## [1.1.0] - 2026-12-27

### Added
- Structured JSON-lines backend logger (`backend/logger.mjs`) with log-level filtering and automatic secret/token redaction.
- Lightweight unauthenticated `GET /health` (`HEAD /health`) liveness endpoint for process supervisors and container healthchecks (keeping `/api/health` authenticated).
- `Dockerfile`, `docker-compose.yml` (Node 22 headless runtime + Ollama container stack), `.dockerignore`, and `.env.example` for isolated environment evaluation.
- Enforced ESLint flat config (`eslint.config.mjs`), `package-lock.json` for reproducible dev installs, Node test coverage execution (`npm run test:coverage`), and Dependabot automation.

## [1.0.0] - 2026-12-20

### Added
- Native macOS Swift `WKWebView` application host paired with zero-runtime-dependency Node.js agent server.
- Query intelligence, Smart Think routing, parallel sub-task swarm, split-pane Artifact Canvas, Apple Silicon SVG telemetry monitor, and 50 Mac & web tools.
