/**
 * Server-side CAPTCHA validation.
 *
 * Validates the verification token from a form submission:
 *   1. Token integrity & scope (cryptographic)
 *   2. Match against session (single-use, expiry check)
 *   3. Optional server-side anti-replay & client cooldown check via `storage`
 *
 * On success, the token is consumed so it cannot be replayed.
 */

import type { IncomingMessage } from 'node:http'
import { CaptchaError } from '../core/errors.js'
import {
  decodeSession,
  encodeSession,
  buildSessionCookie,
  SESSION_COOKIE_NAME,
} from '../core/session.js'
import { readVerificationToken } from '../core/tokens.js'
import type {
  CaptchaStorageAdapter,
  StorageErrorStrategy,
} from './storage/types.js'
import { claimKeyOnce, runStorageOp } from './storage/runtime.js'
import {
  resolveHashedClientKey,
  type CaptchaRequestLike,
} from './client-id.js'

export interface VerifyOptions {
  secret?: string
  /** Cookie attributes used when re-saving the session (after consumption). */
  cookie?: { sameSite?: 'lax' | 'strict' | 'none'; secure?: boolean; maxAgeSec?: number }
  /** Hidden input name to read from FormData. Defaults to `"captchaToken"`. */
  inputName?: string
  /**
   * Optional server-side storage adapter for strict server-side JTI anti-replay
   * and cookie-independent client lock enforcement.
   */
  storage?: CaptchaStorageAdapter
  /** Behaviour when a `storage` operation throws. Defaults to `'fallback-stateless'`. */
  onStorageError?: StorageErrorStrategy
  /** Optional callback invoked whenever a `storage` operation throws. */
  onError?: (err: unknown) => void
  /**
   * Optional request object (e.g. inside an API Route / Node HTTP handler) used
   * to check cookie-independent client lockouts in `storage`.
   */
  req?: CaptchaRequestLike
  /** Trust forwarded proxy headers when deriving client ID. Defaults to `false`. */
  trustProxy?: boolean
  /** Custom client ID extractor. */
  getClientId?(req: Request | IncomingMessage): string | null | Promise<string | null>
}

interface CookieJarLike {
  get(name: string): { value: string } | undefined
  set?(opts: {
    name: string
    value: string
    httpOnly?: boolean
    secure?: boolean
    sameSite?: 'lax' | 'strict' | 'none'
    path?: string
    maxAge?: number
  }): void
}

interface NextHeadersModuleLike {
  cookies: () => CookieJarLike | Promise<CookieJarLike>
  headers?: () => { get(name: string): string | null } | Promise<{ get(name: string): string | null }>
}

async function getNextHeadersModule(): Promise<NextHeadersModuleLike> {
  return (await import('next/headers')) as NextHeadersModuleLike
}

function extractToken(
  input: string | FormData | null | undefined,
  inputName: string,
): string | null {
  if (!input) return null
  if (input instanceof FormData) {
    const val = input.get(inputName)
    return typeof val === 'string' ? val : null
  }
  return typeof input === 'string' ? input : null
}

async function resolveVerifyClientKey(
  opts: VerifyOptions,
  nextMod: NextHeadersModuleLike,
): Promise<string | null> {
  if (!opts.storage) return null
  if (opts.req) {
    return resolveHashedClientKey(opts.req, {
      secret: opts.secret,
      trustProxy: opts.trustProxy,
      getClientId: opts.getClientId,
    })
  }
  if ((opts.trustProxy || opts.getClientId) && typeof nextMod.headers === 'function') {
    try {
      const hdrs = await nextMod.headers()
      return resolveHashedClientKey(
        { headers: hdrs },
        {
          secret: opts.secret,
          trustProxy: opts.trustProxy,
          getClientId: opts.getClientId,
        },
      )
    } catch {
      return null
    }
  }
  return null
}

/**
 * Validate a CAPTCHA — throws `CaptchaError` if invalid.
 *
 * Accepts the raw token string **or** the form's `FormData` directly.
 *
 * Possible thrown error codes (all `CaptchaError`):
 *   - `VERIFICATION_TOKEN_MISSING`   (400) no token in the form / argument
 *   - `VERIFICATION_TOKEN_EXPIRED`   (400) token TTL elapsed
 *   - `VERIFICATION_TOKEN_INVALID`   (400) bad signature, malformed, already
 *                                          consumed, or doesn't match session
 *   - `VERIFICATION_SCOPE_MISMATCH`  (400) token issued for a different scope
 *   - `SESSION_LOCKED`               (429) session / client is in cooldown
 *   - `INTERNAL_ERROR`               (503) storage unavailable when `onStorageError: 'fail-closed'`
 *
 * After a successful verify, the verification record is consumed (cleared from
 * the session cookie and recorded in `storage` if configured) so the same token
 * cannot be replayed sequentially or concurrently.
 *
 * @param token  raw token string, or the form's `FormData`
 * @param scope  expected scope — defaults to `"global"` for single-form apps
 */
export async function verifyCaptchaToken(
  token: string | FormData | null | undefined,
  scope = 'global',
  opts: VerifyOptions = {},
): Promise<void> {
  const raw = extractToken(token, opts.inputName ?? 'captchaToken')
  if (!raw) {
    throw new CaptchaError('VERIFICATION_TOKEN_MISSING', 'Captcha token missing', 400)
  }

  // `readVerificationToken` already maps low-level decrypt failures to
  // VERIFICATION_TOKEN_EXPIRED / VERIFICATION_TOKEN_INVALID — re-throw as-is
  // so the caller sees a precise error code.
  const payload = await readVerificationToken(raw, opts.secret)

  if (payload.scope !== scope) {
    throw new CaptchaError(
      'VERIFICATION_SCOPE_MISMATCH',
      `Captcha token issued for scope '${payload.scope}', expected '${scope}'`,
      400,
    )
  }

  const nextMod = await getNextHeadersModule()
  const jar = await nextMod.cookies()
  const sessionRaw = jar.get(SESSION_COOKIE_NAME)?.value
  const session = await decodeSession(sessionRaw, { secret: opts.secret })
  const now = Date.now()

  // Honour an active session lock (cookie or storage).
  if (session.lockedUntil !== undefined && session.lockedUntil > now) {
    throw new CaptchaError(
      'SESSION_LOCKED',
      'Session is locked. Try again later.',
      429,
    )
  }

  if (opts.storage) {
    const clientKey = await resolveVerifyClientKey(opts, nextMod)
    if (clientKey) {
      const lockRes = await runStorageOp(opts, s => s.get(`lock:${clientKey}`))
      if (lockRes.available && lockRes.value !== null) {
        const lockedUntil = parseInt(lockRes.value, 10)
        if (!Number.isNaN(lockedUntil) && lockedUntil > now) {
          throw new CaptchaError(
            'SESSION_LOCKED',
            'Session is locked. Try again later.',
            429,
          )
        }
      }
    }
  }

  const v = session.verification
  // No verification record at all, or it doesn't match this token's JTI/scope.
  if (!v || v.jti !== payload.jti || v.scope !== scope) {
    throw new CaptchaError(
      'VERIFICATION_TOKEN_INVALID',
      'Captcha token does not match an active verification',
      400,
    )
  }
  // Record exists but TTL elapsed.
  if (v.expiresAt <= now) {
    throw new CaptchaError('VERIFICATION_TOKEN_EXPIRED', 'Captcha token expired', 400)
  }

  // Strict server-side anti-replay via `storage` (atomic SET NX PX).
  if (opts.storage) {
    const remainingMs = Math.max(1, (payload.expiresAt ?? v.expiresAt) - now)
    const claim = await runStorageOp(opts, s =>
      claimKeyOnce(s, `replay:verify:${payload.jti}`, remainingMs),
    )
    if (claim.available && !claim.value) {
      throw new CaptchaError(
        'VERIFICATION_TOKEN_INVALID',
        'Captcha token has already been used',
        400,
      )
    }
  }

  // Consume — clear so the token cannot be replayed via cookie either.
  const updated = { ...session, verification: undefined }
  if (jar.set) {
    const encoded = await encodeSession(updated, {
      secret: opts.secret,
      maxAgeSec: opts.cookie?.maxAgeSec,
    })
    const attrs = buildSessionCookie(encoded, opts.cookie ?? {})
    jar.set({
      name: attrs.name,
      value: attrs.value,
      httpOnly: attrs.httpOnly,
      secure: attrs.secure,
      sameSite: attrs.sameSite,
      path: attrs.path,
      maxAge: attrs.maxAge,
    })
  }
}
