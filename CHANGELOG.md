# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-19

### Added

#### Server & Storage
- Optional pluggable server-side storage layer (`CaptchaStorageAdapter`) with zero added runtime dependencies — omitting `storage` keeps the zero-config stateless encrypted-cookie behavior unchanged
- Built-in storage adapter factories (exported from `react-math-captcha/server` and `react-math-captcha/server/storage`):
  - `createMemoryStorage({ maxEntries?, cleanupIntervalMs?, keyPrefix? })` — bounded in-memory adapter with lazy TTL expiration and `.unref?.()` background cleanup timer
  - `createRedisStorage(client, { keyPrefix?, dialect? })` — structural adapter compatible with `ioredis`, `redis` (`node-redis` v4/v5), and `@upstash/redis`
  - `createKvStorage(kvNamespace, { keyPrefix?, minExpirationTtlSec? })` — adapter for Cloudflare Workers KV (enforcing exact sub-minute TTLs via timestamped envelopes while satisfying Workers KV's 60s minimum `expirationTtl`) and Vercel KV
- Strict server-side `jti` anti-replay across reveal, challenge, and verification tokens (atomic `SET NX PX` via `setIfNotExists` with serialized per-key fallback)
- Cookie-independent failed-attempt & cooldown tracking per hashed client identifier so stripping cookies between requests cannot bypass `maxAttempts` or `lockDurationMs`
- Optional per-client challenge issuance rate limiting (`rateLimit: { windowMs, maxRequests }`), returning HTTP `429` with new `RATE_LIMITED` error code and `retryAfterMs`
- Privacy-safe client identification (`extractClientId`, `hashClientId`, `trustProxy`, and custom `getClientId`): ignores `X-Forwarded-For` / `X-Real-IP` / `CF-Connecting-IP` unless `trustProxy: true` is opted in, and hashes raw client IPs with domain-separated Web Crypto HMAC-SHA256 (`hmacSha256Hex`) before writing storage keys
- Configurable storage outage resilience via `onStorageError` (`'fallback-stateless'` default or `'fail-closed'` HTTP `503`) and `onError` logging hook
- Pre-bound `verify()` helper returned alongside `POST` from `createCaptchaHandler()` (`const { POST, verify } = createCaptchaHandler(...)`), plus matching `storage` / `trustProxy` / `getClientId` / `onStorageError` options on standalone `verifyCaptchaToken()`

#### Core & React
- Added `'RATE_LIMITED'` to `CaptchaErrorCode` and updated `useCaptcha()` to enter cooldown/countdown state on `RATE_LIMITED` responses
- Exposed optional `expiresAt` (epoch ms from JWT `exp`) on `readChallengeToken()`, `readRevealToken()`, and `readVerificationToken()` payloads

### Tested
- Expanded automated test suite to 87 passing tests covering memory/Redis/KV adapters, sequential & concurrent replay prevention, cookie-stripping attack simulation, per-IP rate limiting, raw-IP non-leakage in storage keys, `X-Forwarded-For` spoofing protection, and `onStorageError` resilience

## [0.1.1] - 2026-09-11

### Changed
- Upgraded `jose` to v6 (JWE seal/open behavior unchanged; no public API impact)
- Dropped the `nanoid` dependency — challenge/verification `jti` values are now generated with the built-in `crypto.randomUUID()` (already used elsewhere in the codebase), avoiding a transitive dependency whose newer major requires Node ≥22 while this package targets Node ≥18

## [0.1.0] - 2026-05-09

Initial public release.

### Added

#### Core
- Stateless, encrypted-cookie session engine using JWE (`dir` + `A256GCM` via `jose`)
- Per-session lifecycle state machine: challenge issuance, attempts, reloads, lock-out
- One-time challenges with TTL, max-attempts cooldown, and reload budget
- Drag-to-reveal gate with grace window for repeated reloads (proof-of-human)
- SVG-based challenge rendering — SSR-safe, no canvas, Edge-runtime compatible
- Configurable operators (`+`, `-`, `*`)
- Granular error codes for every failure mode (16 codes total)

#### Server
- `createCaptchaHandler()` — Next.js App Router handler factory with route actions:
  - `?action=gate` — issue gate token
  - `?action=reveal` — redeem gate token, issue first challenge
  - `?action=refresh` — new challenge within reveal grace window
  - default — verify answer
- `verifyCaptchaToken()` — server-side validation accepting either `FormData` or raw token string
- Eager config validation: rejects `lockDurationMs > cookieMaxAgeSec` at construction
- Lock enforcement on the verify endpoint (defends against banking a token before lock)
- Burn-on-fail attempts policy (mismatched / expired / used tokens all decrement budget)
- Environment variable fallbacks: `CAPTCHA_SECRET` → `AUTH_SECRET` → `NEXTAUTH_SECRET`

#### React
- `<MathCaptcha />` — drop-in widget with built-in modal, slider, and verification flow
- `useCaptcha()` — headless hook for custom UI
- Auto-reset on verification token expiry (no stale tokens reach the server)
- Abort-controller-based cancellation for fetch and submit
- Defensive client/server skew handling for `attemptsLeft <= 0`

#### Theming
- `theme` prop with `'light' | 'dark' | 'auto'` presets (auto follows `prefers-color-scheme`)
- `appearance` prop accepting a typed `CaptchaAppearance` object (27 design tokens) — applied as scoped inline CSS variables
- All built-in styles use `var(--rmc-*, fallback)` so plain CSS overrides cascade in from any ancestor
- `disableInjectedStyles` for bring-your-own-CSS setups (Tailwind, CSS Modules, etc.)
- `styleNonce` prop for strict-CSP environments using `style-src 'nonce-...'`

### Tested
- 64 unit tests covering crypto seal/open, generator, lifecycle state machine, token issuance/validation, server handler, and `verifyCaptchaToken`

### Documentation
- Full README with quick-start, server/client/HTTP API reference, theming guide, environment variables, recipes, and security model
- Interactive demo project (`demo-nextjs/`) with three pages: Server Action login, API route login, and a live theming playground showcasing seven preset variants

[0.2.0]: https://github.com/tinoimammp/react-math-captcha/releases/tag/v0.2.0
[0.1.1]: https://github.com/tinoimammp/react-math-captcha/releases/tag/v0.1.1
[0.1.0]: https://github.com/tinoimammp/react-math-captcha/releases/tag/v0.1.0
