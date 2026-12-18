/**
 * Next.js App Router handler factory.
 *
 *   // app/api/captcha/route.ts
 *   import { createCaptchaHandler } from 'react-math-captcha/server'
 *   export const { POST } = createCaptchaHandler()
 *
 * Endpoints:
 *   POST /api/captcha?action=gate     → issue gate token
 *   POST /api/captcha?action=reveal   → redeem gate token → first challenge
 *   POST /api/captcha?action=refresh  → new challenge (within reveal grace)
 *   POST /api/captcha                 → verify answer
 *
 * Edge-runtime compatible (Web APIs + jose only).
 */

import type { IncomingMessage } from 'node:http'
import {
  CaptchaError,
  generateChallenge,
  renderSvg,
  type GeneratorOptions,
  type Operator,
  type CaptchaIssueResponse,
  type CaptchaVerifyResponse,
  type CaptchaFailure,
} from '../core/index.js'
import {
  decodeSession,
  encodeSession,
  buildSessionCookie,
  DEFAULT_SESSION_TTL,
  SESSION_COOKIE_NAME,
  type SessionData,
} from '../core/session.js'
import {
  DEFAULT_LIFECYCLE_CONFIG,
  transition,
  type LifecycleConfig,
} from '../core/lifecycle.js'
import {
  issueChallengeToken,
  issueVerificationToken,
  issueRevealToken,
  readChallengeToken,
  readRevealToken,
} from '../core/tokens.js'
import type {
  CaptchaRevealTokenSuccess,
} from '../core/api-types.js'
import type {
  CaptchaRateLimitConfig,
  CaptchaStorageAdapter,
  StorageErrorStrategy,
} from './storage/types.js'
import {
  claimKeyOnce,
  normalizeIncrement,
  runStorageOp,
} from './storage/runtime.js'
import {
  resolveHashedClientKey,
  type CaptchaRequestLike,
} from './client-id.js'
import { verifyCaptchaToken, type VerifyOptions } from './verify.js'

/** Gate token TTL — long enough for a slow drag, short enough to discourage replay. */
const GATE_TOKEN_TTL_SEC = 60

export interface CreateCaptchaHandlerOptions {
  /** Override env CAPTCHA_SECRET. */
  secret?: string
  /** Restrict operators (e.g. ['+'] for kid-friendly mode). */
  operators?: Operator[]
  /** Override lifecycle thresholds. Code > env > default. */
  lifecycle?: Partial<LifecycleConfig>
  /** Override SVG render options. */
  render?: { width?: number; height?: number; background?: string; foreground?: string }
  /** Cookie attributes overrides. */
  cookie?: { sameSite?: 'lax' | 'strict' | 'none'; secure?: boolean; maxAgeSec?: number }
  /**
   * Optional server-side storage adapter (Memory / Redis / Upstash / KV).
   * Enables strict JTI anti-replay, cookie-independent attempt & cooldown
   * enforcement, and per-client challenge issuance rate limiting.
   * When omitted, runs in zero-config stateless encrypted-cookie mode.
   */
  storage?: CaptchaStorageAdapter
  /**
   * Optional per-client challenge issuance rate limit (`{ windowMs, maxRequests }`).
   * Requires `storage` to be configured.
   */
  rateLimit?: CaptchaRateLimitConfig
  /**
   * Trust forwarded IP headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`)
   * when extracting client identifiers. Only enable behind a trusted reverse proxy.
   * Defaults to `false`.
   */
  trustProxy?: boolean
  /**
   * Custom client identifier extractor. Returned identifiers are hashed via
   * HMAC-SHA256 before writing keys to `storage`.
   */
  getClientId?(req: Request | IncomingMessage): string | null | Promise<string | null>
  /**
   * Behaviour when a `storage` operation throws. Defaults to `'fallback-stateless'`.
   */
  onStorageError?: StorageErrorStrategy
  /**
   * Optional hook invoked whenever a `storage` operation throws (useful for logging).
   */
  onError?: (err: unknown) => void
}

/**
 * Reject configs where the cookie expires before the lock or verification
 * token does — both would silently weaken security (lock bypass / token
 * unredeemable). Also validate `rateLimit` options. Fail fast at construction.
 */
function validateConfig(
  lifecycle: LifecycleConfig,
  cookieMaxAgeSec: number,
  options: CreateCaptchaHandlerOptions,
): void {
  const cookieMs = cookieMaxAgeSec * 1000
  if (lifecycle.lockDurationMs > cookieMs) {
    throw new CaptchaError(
      'CONFIG_ERROR',
      `cookie maxAgeSec (${cookieMaxAgeSec}s) must be >= lockDurationMs `
      + `(${Math.ceil(lifecycle.lockDurationMs / 1000)}s); otherwise abusers can `
      + 'bypass the cooldown by waiting for the cookie to drop.',
      500,
    )
  }
  if (lifecycle.verificationTtlMs > cookieMs) {
    throw new CaptchaError(
      'CONFIG_ERROR',
      `cookie maxAgeSec (${cookieMaxAgeSec}s) must be >= verificationTtlMs `
      + `(${Math.ceil(lifecycle.verificationTtlMs / 1000)}s); a verification token `
      + 'outliving its session cookie cannot be redeemed.',
      500,
    )
  }
  if (options.rateLimit) {
    if (!options.storage) {
      throw new CaptchaError(
        'CONFIG_ERROR',
        'rateLimit requires a storage adapter (e.g. createMemoryStorage() or createRedisStorage()).',
        500,
      )
    }
    if (!Number.isFinite(options.rateLimit.windowMs) || options.rateLimit.windowMs <= 0) {
      throw new CaptchaError(
        'CONFIG_ERROR',
        'rateLimit.windowMs must be a positive number.',
        500,
      )
    }
    if (!Number.isFinite(options.rateLimit.maxRequests) || options.rateLimit.maxRequests < 1) {
      throw new CaptchaError(
        'CONFIG_ERROR',
        'rateLimit.maxRequests must be >= 1.',
        500,
      )
    }
  }
}

/** Read a positive integer env var. */
function envInt(key: string): number | undefined {
  const v = typeof process !== 'undefined' ? process.env?.[key] : undefined
  if (!v) return undefined
  const n = parseInt(v, 10)
  return isNaN(n) || n <= 0 ? undefined : n
}

/** Merge config: code option > env var > default. */
function resolveLifecycleConfig(override?: Partial<LifecycleConfig>): LifecycleConfig {
  const D = DEFAULT_LIFECYCLE_CONFIG
  return {
    challengeTtlMs:    override?.challengeTtlMs    ?? (envInt('CAPTCHA_TTL_SEC')      != null ? envInt('CAPTCHA_TTL_SEC')!  * 1000 : D.challengeTtlMs),
    verificationTtlMs: override?.verificationTtlMs ?? D.verificationTtlMs,
    maxAttempts:       override?.maxAttempts        ?? envInt('CAPTCHA_MAX_ATTEMPTS')  ?? D.maxAttempts,
    maxReloads:        override?.maxReloads         ?? envInt('CAPTCHA_MAX_RELOADS')   ?? D.maxReloads,
    lockDurationMs:    override?.lockDurationMs     ?? (envInt('CAPTCHA_LOCK_SEC')     != null ? envInt('CAPTCHA_LOCK_SEC')! * 1000 : D.lockDurationMs),
    revealGraceMs:     override?.revealGraceMs      ?? (envInt('CAPTCHA_REVEAL_GRACE_SEC') != null ? envInt('CAPTCHA_REVEAL_GRACE_SEC')! * 1000 : D.revealGraceMs),
  }
}

interface NextCookieJar {
  get(name: string): { value: string } | undefined
  set(opts: {
    name: string
    value: string
    httpOnly?: boolean
    secure?: boolean
    sameSite?: 'lax' | 'strict' | 'none'
    path?: string
    maxAge?: number
  }): void
}

export interface NextLikeRequest extends CaptchaRequestLike {
  url: string
  method: string
  cookies: NextCookieJar
  json(): Promise<unknown>
}

function jsonResponse(
  data: unknown,
  init: { status?: number; setCookie?: string } = {},
) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  if (init.setCookie) headers.append('set-cookie', init.setCookie)
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers,
  })
}

function errorResponse(err: unknown) {
  if (err instanceof CaptchaError) {
    return jsonResponse(
      { ok: false, error: err.code, message: err.message },
      { status: err.status },
    )
  }
  // Non-CaptchaError = bug or runtime failure. Surface as 500 with generic
  // message so we don't leak internals.
  return jsonResponse(
    { ok: false, error: 'INTERNAL_ERROR', message: 'Unexpected server error' },
    { status: 500 },
  )
}

function serializeCookie(attrs: ReturnType<typeof buildSessionCookie>): string {
  const parts: string[] = [`${attrs.name}=${attrs.value}`]
  parts.push(`Path=${attrs.path}`)
  parts.push(`Max-Age=${attrs.maxAge}`)
  parts.push('HttpOnly')
  if (attrs.secure) parts.push('Secure')
  parts.push(`SameSite=${attrs.sameSite.charAt(0).toUpperCase() + attrs.sameSite.slice(1)}`)
  return parts.join('; ')
}

async function loadSession(
  cookies: NextCookieJar,
  secret?: string,
): Promise<SessionData> {
  const raw = cookies.get(SESSION_COOKIE_NAME)?.value
  return decodeSession(raw, { secret })
}

async function buildSetCookie(
  session: SessionData,
  options: CreateCaptchaHandlerOptions,
): Promise<string> {
  const encoded = await encodeSession(session, {
    secret: options.secret,
    maxAgeSec: options.cookie?.maxAgeSec,
  })
  return serializeCookie(buildSessionCookie(encoded, options.cookie ?? {}))
}

function mergeLifecycle(opts?: Partial<LifecycleConfig>): LifecycleConfig {
  return resolveLifecycleConfig(opts)
}

async function getClientKeyForRequest(
  req: NextLikeRequest,
  options: CreateCaptchaHandlerOptions,
): Promise<string | null> {
  if (!options.storage) return null
  return resolveHashedClientKey(req, {
    secret: options.secret,
    trustProxy: options.trustProxy,
    getClientId: options.getClientId,
  })
}

/**
 * Check both cookie `session.lockedUntil` and server-side `lock:<clientKey>`.
 * Returns a `429 SESSION_LOCKED` Response when locked, or `null` otherwise.
 */
async function enforceActiveLock(
  session: SessionData,
  clientKey: string | null,
  options: CreateCaptchaHandlerOptions,
  now: number,
): Promise<Response | null> {
  const cookieLock = session.lockedUntil && session.lockedUntil > now ? session.lockedUntil : 0
  let storageLock = 0

  if (options.storage && clientKey) {
    const lockRes = await runStorageOp(options, s => s.get(`lock:${clientKey}`))
    if (lockRes.available && lockRes.value !== null) {
      const parsed = parseInt(lockRes.value, 10)
      if (!Number.isNaN(parsed) && parsed > now) {
        storageLock = parsed
      }
    }
  }

  const lockedUntil = Math.max(cookieLock, storageLock)
  if (lockedUntil <= now) return null

  const syncedSession: SessionData =
    session.lockedUntil === lockedUntil ? session : { ...session, lockedUntil }
  const setCookie = await buildSetCookie(syncedSession, options)
  const payload: CaptchaFailure = {
    ok: false,
    error: 'SESSION_LOCKED',
    message: 'Session is locked. Try again later.',
    retryAfterMs: lockedUntil - now,
  }
  return jsonResponse(payload, { status: 429, setCookie })
}

/**
 * Issue a gate token. Honours session & storage lock; doesn't mutate counters.
 */
async function handleGate(
  req: NextLikeRequest,
  options: CreateCaptchaHandlerOptions,
  clientKey: string | null,
) {
  const session = await loadSession(req.cookies, options.secret)
  const now = Date.now()

  const lockResponse = await enforceActiveLock(session, clientKey, options, now)
  if (lockResponse) return lockResponse

  const jti = crypto.randomUUID()
  const revealToken = await issueRevealToken(jti, GATE_TOKEN_TTL_SEC, options.secret)
  const setCookie = await buildSetCookie(session, options)

  const payload: CaptchaRevealTokenSuccess = {
    ok: true,
    revealToken,
    expiresAt: now + GATE_TOKEN_TTL_SEC * 1000,
  }
  return jsonResponse(payload, { setCookie })
}

/**
 * Validate and consume the gate token from POST body. `readRevealToken` maps
 * decrypt failures to REVEAL_TOKEN_EXPIRED / REVEAL_TOKEN_INVALID. When
 * `storage` is configured, each gate token `jti` is strictly single-use.
 */
async function consumeGateToken(
  req: NextLikeRequest,
  options: CreateCaptchaHandlerOptions,
) {
  const body = (await req.json().catch(() => null)) as
    | { revealToken?: unknown }
    | null
  if (!body || typeof body.revealToken !== 'string' || !body.revealToken) {
    throw new CaptchaError('REVEAL_TOKEN_MISSING', 'revealToken required')
  }
  const tokenPayload = await readRevealToken(body.revealToken, options.secret)

  if (options.storage) {
    const now = Date.now()
    const remainingMs = Math.max(
      1,
      (tokenPayload.expiresAt ?? now + GATE_TOKEN_TTL_SEC * 1000) - now,
    )
    const claim = await runStorageOp(options, s =>
      claimKeyOnce(s, `replay:reveal:${tokenPayload.jti}`, remainingMs),
    )
    if (claim.available && !claim.value) {
      throw new CaptchaError('REVEAL_TOKEN_INVALID', 'Reveal token already used', 400)
    }
  }

  return tokenPayload
}

/**
 * Issue a challenge.
 *
 *   REVEAL   — after gate token redemption. Stamps revealedAt = now.
 *   REFRESH  — "New Challenge" click. Requires fresh revealedAt within grace.
 */
async function handleIssue(
  req: NextLikeRequest,
  options: CreateCaptchaHandlerOptions,
  kind: 'REFRESH' | 'REVEAL',
  clientKey: string | null,
  preloadedSession?: SessionData,
) {
  const lifecycle = mergeLifecycle(options.lifecycle)
  const session = preloadedSession ?? await loadSession(req.cookies, options.secret)
  const now = Date.now()

  if (!preloadedSession) {
    const lockResponse = await enforceActiveLock(session, clientKey, options, now)
    if (lockResponse) return lockResponse
  }

  // Refresh requires recent reveal. Lock auto-clear strips revealedAt too
  // (post-cooldown = fresh start, fresh proof).
  if (kind === 'REFRESH') {
    const stillLocked = session.lockedUntil !== undefined && session.lockedUntil > now
    const recentlyRevealed
      = !stillLocked
      && session.revealedAt !== undefined
      && (now - session.revealedAt) <= lifecycle.revealGraceMs
    if (!recentlyRevealed) {
      throw new CaptchaError(
        'REVEAL_TOKEN_MISSING',
        'Reveal required before requesting a new challenge',
        400,
      )
    }
  }

  // Optional per-client challenge issuance rate limiting.
  if (options.rateLimit && options.storage && clientKey) {
    const rl = options.rateLimit
    const incOutcome = await runStorageOp(options, s =>
      s.increment(`ratelimit:${clientKey}`, rl.windowMs),
    )
    if (incOutcome.available) {
      const { count, resetAt } = normalizeIncrement(incOutcome.value, now, rl.windowMs)
      if (count > rl.maxRequests) {
        const setCookie = await buildSetCookie(session, options)
        const payload: CaptchaFailure = {
          ok: false,
          error: 'RATE_LIMITED',
          message: 'Too many challenge requests. Try again later.',
          retryAfterMs: Math.max(1, resetAt - now),
        }
        return jsonResponse(payload, { status: 429, setCookie })
      }
    }
  }

  const generatorOptions: GeneratorOptions = options.operators ? { operators: options.operators } : {}
  const challenge = generateChallenge(generatorOptions)

  // REVEAL stamps revealedAt (via GENERATE); REFRESH bumps the reload counter.
  const result = transition(
    session,
    kind === 'REFRESH'
      ? { type: 'RELOAD', challenge }
      : { type: 'GENERATE', challenge },
    lifecycle,
    now,
  )

  // Lock case: state mutated to lockedUntil; no challenge issued.
  if (!result.challengeJti || !result.state.challenge) {
    const lockedUntil = result.state.lockedUntil ?? now + lifecycle.lockDurationMs
    if (options.storage && clientKey) {
      await runStorageOp(options, s =>
        s.set(`lock:${clientKey}`, String(lockedUntil), Math.max(1, lockedUntil - now)),
      )
    }
    const setCookie = await buildSetCookie(result.state, options)
    const retryAfter = Math.max(0, lockedUntil - now)
    const payload: CaptchaIssueResponse = {
      ok: false,
      error: 'SESSION_LOCKED',
      message: 'Session is locked. Try again later.',
      retryAfterMs: retryAfter,
    }
    return jsonResponse(payload, { status: 429, setCookie })
  }

  const ttlSec = Math.ceil(lifecycle.challengeTtlMs / 1000)
  const challengeToken = await issueChallengeToken(result.challengeJti, ttlSec, options.secret)
  const svg = renderSvg(challenge, options.render)
  const setCookie = await buildSetCookie(result.state, options)

  const payload: CaptchaIssueResponse = {
    ok: true,
    challengeToken,
    svg,
    expiresAt: result.state.challenge.expiresAt,
  }
  return jsonResponse(payload, { setCookie })
}

async function handleVerify(
  req: NextLikeRequest,
  options: CreateCaptchaHandlerOptions,
  clientKey: string | null,
) {
  const lifecycle = mergeLifecycle(options.lifecycle)
  const session = await loadSession(req.cookies, options.secret)
  const initialNow = Date.now()

  // Cheap-check active lock before decrypting tokens — locked bots hammering
  // verify should not amplify CPU load via JWE decryption.
  const lockResponse = await enforceActiveLock(session, clientKey, options, initialNow)
  if (lockResponse) return lockResponse

  const body = (await req.json().catch(() => null)) as
    | { challengeToken?: unknown; answer?: unknown; scope?: unknown }
    | null
  if (!body) throw new CaptchaError('INVALID_INPUT', 'Invalid JSON body')

  const challengeToken = body.challengeToken
  const answerRaw = body.answer
  const scope = body.scope

  if (typeof challengeToken !== 'string' || !challengeToken) {
    throw new CaptchaError('CHALLENGE_TOKEN_MISSING', 'challengeToken required')
  }
  if (typeof scope !== 'string' || !scope) {
    throw new CaptchaError('INVALID_INPUT', 'scope required')
  }
  const answerNum
    = typeof answerRaw === 'number'
      ? answerRaw
      : typeof answerRaw === 'string' && /^-?\d+$/.test(answerRaw.trim())
        ? parseInt(answerRaw.trim(), 10)
        : NaN
  if (Number.isNaN(answerNum)) {
    throw new CaptchaError('INVALID_INPUT', 'answer must be an integer')
  }

  const tokenPayload = await readChallengeToken(challengeToken, options.secret)
  const now = Date.now()

  // Atomically consume the challenge token ID in storage so the same challenge
  // cannot be replayed concurrently or sequentially across cloned cookies.
  let alreadyConsumedInStorage = false
  if (options.storage) {
    const remainingMs = Math.max(
      1,
      (tokenPayload.expiresAt ?? now + lifecycle.challengeTtlMs) - now,
    )
    const claim = await runStorageOp(options, s =>
      claimKeyOnce(s, `replay:challenge:${tokenPayload.jti}`, remainingMs),
    )
    if (claim.available && !claim.value) {
      alreadyConsumedInStorage = true
    }
  }

  const ch = session.challenge

  // All failure paths burn an attempt — wrong answer, mismatched token,
  // already-used, expired challenge. Otherwise bots could grind verify
  // without ever tripping maxAttempts.
  const failureCode
    : 'CHALLENGE_NOT_FOUND' | 'CHALLENGE_ALREADY_USED' | 'CHALLENGE_TOKEN_EXPIRED' | 'INCORRECT_ANSWER' | null
    = alreadyConsumedInStorage
      ? 'CHALLENGE_ALREADY_USED'
      : !ch || ch.jti !== tokenPayload.jti
        ? 'CHALLENGE_NOT_FOUND'
        : ch.used
          ? 'CHALLENGE_ALREADY_USED'
          : ch.expiresAt <= now
            ? 'CHALLENGE_TOKEN_EXPIRED'
            : answerNum !== ch.answer
              ? 'INCORRECT_ANSWER'
              : null

  if (failureCode !== null) {
    const result = transition(session, { type: 'VERIFY_FAIL' }, lifecycle, now)
    let nextState = result.state

    if (options.storage && clientKey) {
      const attemptWindowMs = Math.max(lifecycle.lockDurationMs, lifecycle.revealGraceMs)
      const attOutcome = await runStorageOp(options, s =>
        s.increment(`attempts:${clientKey}`, attemptWindowMs),
      )
      const storageAttempts = attOutcome.available
        ? normalizeIncrement(attOutcome.value, now, attemptWindowMs).count
        : 0
      const effectiveAttempts = Math.max(nextState.attempts, storageAttempts)

      if (effectiveAttempts >= lifecycle.maxAttempts || (nextState.lockedUntil && nextState.lockedUntil > now)) {
        const lockedUntil = Math.max(nextState.lockedUntil ?? 0, now + lifecycle.lockDurationMs)
        nextState = { ...nextState, attempts: effectiveAttempts, lockedUntil }
        await runStorageOp(options, async (s) => {
          await s.set(`lock:${clientKey}`, String(lockedUntil), Math.max(1, lockedUntil - now))
          if (s.delete) {
            await s.delete(`attempts:${clientKey}`)
          }
        })
      } else {
        nextState = { ...nextState, attempts: effectiveAttempts }
      }
    }

    const setCookie = await buildSetCookie(nextState, options)
    if (nextState.lockedUntil && nextState.lockedUntil > now) {
      const payload: CaptchaFailure = {
        ok: false,
        error: 'SESSION_LOCKED',
        message: 'Session is locked. Try again later.',
        retryAfterMs: nextState.lockedUntil - now,
      }
      return jsonResponse(payload, { status: 429, setCookie })
    }
    const attemptsLeft = Math.max(0, lifecycle.maxAttempts - nextState.attempts)
    if (failureCode === 'INCORRECT_ANSWER') {
      const payload: CaptchaFailure = {
        ok: false,
        error: 'INCORRECT_ANSWER',
        message: `Incorrect answer. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} remaining.`,
        attempts: nextState.attempts,
        attemptsLeft,
        maxAttempts: lifecycle.maxAttempts,
      }
      return jsonResponse(payload, { status: 400, setCookie })
    }
    const messageByCode: Record<
      Exclude<NonNullable<typeof failureCode>, 'INCORRECT_ANSWER'>,
      string
    > = {
      CHALLENGE_NOT_FOUND:     'No active challenge for this session',
      CHALLENGE_ALREADY_USED:  'Challenge already used',
      CHALLENGE_TOKEN_EXPIRED: 'Challenge expired',
    }
    const payload: CaptchaFailure = {
      ok: false,
      error: failureCode,
      message: messageByCode[failureCode],
    }
    return jsonResponse(payload, { status: 400, setCookie })
  }

  const result = transition(session, { type: 'VERIFY_SUCCESS', scope }, lifecycle, now)
  if (!result.verificationJti || !result.state.verification) {
    throw new CaptchaError('INTERNAL_ERROR', 'Failed to issue verification', 500)
  }

  if (options.storage && clientKey) {
    await runStorageOp(options, async (s) => {
      if (s.delete) {
        await s.delete(`attempts:${clientKey}`)
      }
    })
  }

  const setCookie = await buildSetCookie(result.state, options)
  const verTtlSec = Math.ceil(lifecycle.verificationTtlMs / 1000)
  const verificationToken = await issueVerificationToken(
    result.verificationJti,
    scope,
    verTtlSec,
    options.secret,
  )
  const payload: CaptchaVerifyResponse = {
    ok: true,
    verificationToken,
    expiresAt: result.state.verification.expiresAt,
  }
  return jsonResponse(payload, { setCookie })
}

export function createCaptchaHandler(options: CreateCaptchaHandlerOptions = {}) {
  // Validate at construction so misconfigs surface at server start, not in production.
  validateConfig(
    resolveLifecycleConfig(options.lifecycle),
    options.cookie?.maxAgeSec ?? DEFAULT_SESSION_TTL,
    options,
  )

  async function POST(req: NextLikeRequest): Promise<Response> {
    try {
      const clientKey = await getClientKeyForRequest(req, options)
      const url = new URL(req.url)
      const action = url.searchParams.get('action')
      if (action === 'refresh') {
        return await handleIssue(req, options, 'REFRESH', clientKey)
      }
      if (action === 'gate') {
        return await handleGate(req, options, clientKey)
      }
      if (action === 'reveal') {
        // Cheap-check the lock before decrypting the gate token — bots
        // hammering a locked session shouldn't amplify load via crypto work.
        const session = await loadSession(req.cookies, options.secret)
        const now = Date.now()
        const lockResponse = await enforceActiveLock(session, clientKey, options, now)
        if (lockResponse) return lockResponse
        await consumeGateToken(req, options)
        return await handleIssue(req, options, 'REVEAL', clientKey, session)
      }
      return await handleVerify(req, options, clientKey)
    } catch (err) {
      return errorResponse(err)
    }
  }

  /**
   * Convenience verification helper pre-bound with this handler's `secret`,
   * `cookie`, `storage`, `onStorageError`, `onError`, `trustProxy`, and `getClientId`.
   */
  async function verify(
    token: string | FormData | null | undefined,
    scope = 'global',
    overrideOpts: VerifyOptions = {},
  ): Promise<void> {
    return verifyCaptchaToken(token, scope, {
      secret: options.secret,
      cookie: options.cookie,
      storage: options.storage,
      onStorageError: options.onStorageError,
      onError: options.onError,
      trustProxy: options.trustProxy,
      getClientId: options.getClientId,
      ...overrideOpts,
    })
  }

  return { POST, verify }
}
