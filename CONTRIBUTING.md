# Contributing to LocalGravity

## Requirements

- **Node.js `>=22.0.0`** (uses built-in `fetch`, `node:test`, and ES2024 modules)
- **macOS 14+** with Xcode Command Line Tools (`swiftc`) when building `LocalGravity.app`

## Local Setup & Verification

```bash
npm ci
npm run lint
npm run check
npm run test:coverage
```

- **Zero runtime dependencies:** Do not add packages to `"dependencies"` in `package.json`. Runtime code in `backend/` and `ui/` uses standard Node.js / Web platform APIs only.
- **Tool count parity:** Whenever adding or removing a tool in `backend/tools/registry.mjs`, update the tool count in `package.json` and `README.md` so `test/extra-tools.test.mjs` passes.
- **Security boundaries:** All `/api/*` endpoints require `X-Auth-Token` or the `HttpOnly; SameSite=Strict` bootstrap cookie, and mutating endpoints enforce same-origin validation.
