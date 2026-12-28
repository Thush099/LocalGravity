# Security Policy

## Architecture Guarantees

- **Loopback-only by default:** On macOS, the agent backend binds to `127.0.0.1` (`LOCALGRAVITY_HOST`) and requires a 256-bit per-instance session token (`X-Auth-Token` or `SameSite=Strict; HttpOnly` cookie) across `/api/*`.
- **Isolated Artifact Canvas:** Generated HTML/SVG previews render inside a sandboxed origin with restrictive Content-Security-Policy headers and zero access to parent DOM or auth cookies.
- **SSRF & filesystem guards:** Outbound web fetches pass through `backend/net-guard.mjs` (`safePublicFetch`) and path/command tools pass through `backend/tools/safety.mjs`.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories or by emailing `thushanth.20241544@iit.ac.lk` with reproduction details before public disclosure.
