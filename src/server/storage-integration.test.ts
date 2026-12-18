import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import {
  createCaptchaHandler,
  createMemoryStorage,
  CaptchaError,
  type CaptchaStorageAdapter,
} from './index.js'
import {
  decodeSession,
  encodeSession,
  SESSION_COOKIE_NAME,
  type SessionData,
} from '../core/session.js'
import type {
  CaptchaIssueResponse,
  CaptchaRevealTokenResponse,
  CaptchaVerifyResponse,
} from '../core/api-types.js'

interface StoredCookie {
  value: string
}
const nextCookieStore = new Map<string, StoredCookie>()

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) => nextCookieStore.get(name),
    set: (opts: { name: string; value: string }) => {
      nextCookieStore.set(opts.name, { value: opts.value })
    },
  }),
}))

import { verifyCaptchaToken } from './verify.js'

function makeCookies(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  return {
    get: (name: string) => {
      const v = store.get(name)
      return v !== undefined ? { value: v } : undefined
    },
    set: () => {},
  }
}

function makeReq(opts: {
  url: string
  method?: 'GET' | 'POST'
  cookies?: Record<string, string>
  headers?: Record<string, string>
  ip?: string
  body?: unknown
}) {
  return {
    url: opts.url,
    method: opts.method ?? 'POST',
    headers: new Headers(opts.headers ?? {}),
    ip: opts.ip,
    cookies: makeCookies(opts.cookies ?? {}),
    json: async () => opts.body ?? {},
  }
}

function parseSetCookie(setCookieHeader: string | null): Record<string, string> {
  if (!setCookieHeader) return {}
  const firstPair = setCookieHeader.split(';')[0]!
  const eq = firstPair.indexOf('=')
  if (eq === -1) return {}
  return { [firstPair.slice(0, eq).trim()]: firstPair.slice(eq + 1).trim() }
}

/** Helper to run gate -> reveal and inspect the encrypted session answer in tests. */
async function issueRevealedChallenge(
  handler: ReturnType<typeof createCaptchaHandler>,
  headers: Record<string, string> = {},
) {
  const gateRes = await handler.POST(
    makeReq({
      url: 'http://localhost/api/captcha?action=gate',
      headers,
      body: {},
    }),
  )
  expect(gateRes.status).toBe(200)
  const gateBody = (await gateRes.json()) as CaptchaRevealTokenResponse
  if (!gateBody.ok) throw new Error(`Gate failed: ${gateBody.error}`)
  const gateCookies = parseSetCookie(gateRes.headers.get('set-cookie'))

  const revealRes = await handler.POST(
    makeReq({
      url: 'http://localhost/api/captcha?action=reveal',
      headers,
      cookies: gateCookies,
      body: { revealToken: gateBody.revealToken },
    }),
  )
  expect(revealRes.status).toBe(200)
  const revealBody = (await revealRes.json()) as CaptchaIssueResponse
  if (!revealBody.ok) throw new Error(`Reveal failed: ${revealBody.error}`)
  const revealCookies = parseSetCookie(revealRes.headers.get('set-cookie'))

  const decoded = await decodeSession(revealCookies[SESSION_COOKIE_NAME])
  const answer = decoded.challenge!.answer

  return {
    revealToken: gateBody.revealToken,
    gateCookies,
    challengeToken: revealBody.challengeToken,
    revealCookies,
    answer,
  }
}

describe('Storage integration — backward compatibility, anti-replay, lockouts & resilience', () => {
  const SECRET = '12345678901234567890123456789012'

  beforeAll(() => {
    process.env.CAPTCHA_SECRET = SECRET
  })

  beforeEach(() => {
    nextCookieStore.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('maintains 100% zero-config stateless default behavior when storage is omitted', async () => {
    const handler = createCaptchaHandler()
    const { challengeToken, revealCookies, answer } = await issueRevealedChallenge(handler)

    const verifyRes = await handler.POST(
      makeReq({
        url: 'http://localhost/api/captcha',
        cookies: revealCookies,
        body: { challengeToken, answer, scope: 'login' },
      }),
    )
    expect(verifyRes.status).toBe(200)
    const verifyBody = (await verifyRes.json()) as CaptchaVerifyResponse
    expect(verifyBody.ok).toBe(true)
    if (!verifyBody.ok) return

    const postVerifyCookies = parseSetCookie(verifyRes.headers.get('set-cookie'))
    nextCookieStore.set(SESSION_COOKIE_NAME, {
      value: postVerifyCookies[SESSION_COOKIE_NAME]!,
    })

    await expect(verifyCaptchaToken(verifyBody.verificationToken, 'login')).resolves.toBeUndefined()
    // Cookie cleared after consumption -> second attempt fails even in stateless mode.
    await expect(verifyCaptchaToken(verifyBody.verificationToken, 'login')).rejects.toMatchObject({
      code: 'VERIFICATION_TOKEN_INVALID',
    })
  })

  describe('Strict server-side anti-replay', () => {
    it('rejects sequential and concurrent replay of the same challengeToken + pre-verify cookie', async () => {
      const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
      const setIfNotExistsSpy = vi.spyOn(storage, 'setIfNotExists')
      const handler = createCaptchaHandler({
        storage,
        lifecycle: { challengeTtlMs: 25_000 },
      })

      // 1) Sequential replay with cloned pre-verify cookie
      const c1 = await issueRevealedChallenge(handler)
      const firstRes = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          cookies: c1.revealCookies,
          body: { challengeToken: c1.challengeToken, answer: c1.answer, scope: 'global' },
        }),
      )
      expect(firstRes.status).toBe(200)

      // Check TTL passed to storage matches remaining lifetime of the 25s challenge token.
      const challengeCall = setIfNotExistsSpy.mock.calls.find(([k]) =>
        k.startsWith('replay:challenge:'),
      )
      expect(challengeCall).toBeDefined()
      expect(challengeCall![2]).toBeGreaterThan(20_000)
      expect(challengeCall![2]).toBeLessThanOrEqual(26_000)

      // Re-submit exact same challengeToken + OLD pre-verify cookie:
      const replayRes = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          cookies: c1.revealCookies,
          body: { challengeToken: c1.challengeToken, answer: c1.answer, scope: 'global' },
        }),
      )
      expect(replayRes.status).toBe(400)
      expect(await replayRes.json()).toMatchObject({
        ok: false,
        error: 'CHALLENGE_ALREADY_USED',
      })

      // 2) Concurrent replay with identical pre-verify cookie
      const c2 = await issueRevealedChallenge(handler)
      const [concA, concB] = await Promise.all([
        handler.POST(
          makeReq({
            url: 'http://localhost/api/captcha',
            cookies: c2.revealCookies,
            body: { challengeToken: c2.challengeToken, answer: c2.answer, scope: 'global' },
          }),
        ),
        handler.POST(
          makeReq({
            url: 'http://localhost/api/captcha',
            cookies: c2.revealCookies,
            body: { challengeToken: c2.challengeToken, answer: c2.answer, scope: 'global' },
          }),
        ),
      ])

      const statuses = [concA.status, concB.status].sort()
      expect(statuses).toEqual([200, 400])
      const bodies = await Promise.all([concA.json(), concB.json()])
      const failedBody = bodies.find((b: { ok: boolean }) => !b.ok)
      expect(failedBody).toMatchObject({ error: 'CHALLENGE_ALREADY_USED' })
      storage.dispose()
    })

    it('rejects sequential and concurrent replay of verificationToken even when old cookie is re-sent', async () => {
      const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
      const handler = createCaptchaHandler({ storage })

      const { challengeToken, revealCookies, answer } = await issueRevealedChallenge(handler)
      const verifyRes = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          cookies: revealCookies,
          body: { challengeToken, answer, scope: 'checkout' },
        }),
      )
      const verifyBody = (await verifyRes.json()) as CaptchaVerifyResponse
      expect(verifyBody.ok).toBe(true)
      if (!verifyBody.ok) return

      const savedCookieValue = parseSetCookie(verifyRes.headers.get('set-cookie'))[
        SESSION_COOKIE_NAME
      ]!

      // Seed cookie & run two CONCURRENT form verifications with the same cookie snapshot.
      nextCookieStore.set(SESSION_COOKIE_NAME, { value: savedCookieValue })
      const results = await Promise.allSettled([
        handler.verify(verifyBody.verificationToken, 'checkout'),
        handler.verify(verifyBody.verificationToken, 'checkout'),
      ])

      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[]
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toMatchObject({
        code: 'VERIFICATION_TOKEN_INVALID',
      })

      // Sequential replay where attacker explicitly restores the original pre-consumption cookie:
      nextCookieStore.set(SESSION_COOKIE_NAME, { value: savedCookieValue })
      await expect(
        verifyCaptchaToken(verifyBody.verificationToken, 'checkout', { storage }),
      ).rejects.toMatchObject({
        code: 'VERIFICATION_TOKEN_INVALID',
      })

      storage.dispose()
    })

    it('rejects gate revealToken replay and works with custom adapters omitting setIfNotExists', async () => {
      // Minimal custom adapter WITHOUT `setIfNotExists` to exercise the fallback lock path.
      const map = new Map<string, string>()
      const customStorage: CaptchaStorageAdapter = {
        async get(key) {
          return map.get(key) ?? null
        },
        async set(key, value) {
          map.set(key, value)
        },
        async increment(key) {
          const next = parseInt(map.get(key) ?? '0', 10) + 1
          map.set(key, String(next))
          return next
        },
      }

      const handler = createCaptchaHandler({ storage: customStorage })
      const gateRes = await handler.POST(
        makeReq({ url: 'http://localhost/api/captcha?action=gate', body: {} }),
      )
      const gateBody = (await gateRes.json()) as CaptchaRevealTokenResponse
      expect(gateBody.ok).toBe(true)
      if (!gateBody.ok) return
      const gateCookies = parseSetCookie(gateRes.headers.get('set-cookie'))

      // Concurrent redemption of the exact same revealToken:
      const [rev1, rev2] = await Promise.all([
        handler.POST(
          makeReq({
            url: 'http://localhost/api/captcha?action=reveal',
            cookies: gateCookies,
            body: { revealToken: gateBody.revealToken },
          }),
        ),
        handler.POST(
          makeReq({
            url: 'http://localhost/api/captcha?action=reveal',
            cookies: gateCookies,
            body: { revealToken: gateBody.revealToken },
          }),
        ),
      ])

      expect([rev1.status, rev2.status].sort()).toEqual([200, 400])
    })
  })

  describe('Cookie-stripping attack simulation', () => {
    it('enforces maxAttempts & lockDurationMs per hashed IP even when bot drops cookies on every request', async () => {
      vi.useFakeTimers()
      const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
      const handler = createCaptchaHandler({
        storage,
        trustProxy: true,
        lifecycle: {
          maxAttempts: 3,
          lockDurationMs: 10 * 60_000,
        },
      })

      const botHeaders = { 'x-forwarded-for': '198.51.100.77' }
      const legitUserHeaders = { 'x-forwarded-for': '203.0.113.5' }

      // Attempt 1 (fresh session, bot drops cookies immediately after failure)
      const round1 = await issueRevealedChallenge(handler, botHeaders)
      const fail1 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers: botHeaders,
          cookies: round1.revealCookies,
          body: { challengeToken: round1.challengeToken, answer: round1.answer + 1, scope: 'global' },
        }),
      )
      expect(fail1.status).toBe(400)
      expect(await fail1.json()).toMatchObject({
        ok: false,
        error: 'INCORRECT_ANSWER',
        attempts: 1,
        attemptsLeft: 2,
      })

      // Attempt 2 — bot DROPS all cookies and starts a completely fresh gate -> reveal flow!
      const round2 = await issueRevealedChallenge(handler, botHeaders)
      const fail2 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers: botHeaders,
          cookies: round2.revealCookies,
          body: { challengeToken: round2.challengeToken, answer: round2.answer + 1, scope: 'global' },
        }),
      )
      expect(fail2.status).toBe(400)
      expect(await fail2.json()).toMatchObject({
        ok: false,
        error: 'INCORRECT_ANSWER',
        attempts: 2,
        attemptsLeft: 1,
      })

      // Attempt 3 — bot DROPS cookies again; 3rd wrong answer must trigger 429 SESSION_LOCKED!
      const round3 = await issueRevealedChallenge(handler, botHeaders)
      const fail3 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers: botHeaders,
          cookies: round3.revealCookies,
          body: { challengeToken: round3.challengeToken, answer: round3.answer + 1, scope: 'global' },
        }),
      )
      expect(fail3.status).toBe(429)
      const lockBody = await fail3.json()
      expect(lockBody).toMatchObject({
        ok: false,
        error: 'SESSION_LOCKED',
      })
      expect(lockBody.retryAfterMs).toBeGreaterThan(9 * 60_000)

      // Bot drops cookies AGAIN and tries gate, reveal, refresh, and verify — all must return 429!
      const blockedGate = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          headers: botHeaders,
          body: {},
        }),
      )
      expect(blockedGate.status).toBe(429)
      expect(await blockedGate.json()).toMatchObject({ error: 'SESSION_LOCKED' })

      const blockedReveal = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=reveal',
          headers: botHeaders,
          body: { revealToken: 'anything' },
        }),
      )
      expect(blockedReveal.status).toBe(429)

      const blockedVerify = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers: botHeaders,
          body: { challengeToken: 'anything', answer: 1, scope: 'global' },
        }),
      )
      expect(blockedVerify.status).toBe(429)

      // Also verify that verifyCaptchaToken rejects a banked token from the locked IP!
      const bankedJti = 'banked-jti'
      const { issueVerificationToken } = await import('../core/tokens.js')
      const bankedToken = await issueVerificationToken(bankedJti, 'global', 30)
      const bankedSession: SessionData = {
        v: 1,
        attempts: 0,
        reloads: 0,
        verification: { jti: bankedJti, scope: 'global', expiresAt: Date.now() + 30_000 },
      }
      nextCookieStore.set(SESSION_COOKIE_NAME, { value: await encodeSession(bankedSession) })
      await expect(
        handler.verify(bankedToken, 'global', {
          req: { headers: new Headers(botHeaders) },
        }),
      ).rejects.toMatchObject({ code: 'SESSION_LOCKED', status: 429 })

      // Meanwhile, a legitimate user on a different IP is completely unaffected:
      const legit = await issueRevealedChallenge(handler, legitUserHeaders)
      const legitVerify = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers: legitUserHeaders,
          cookies: legit.revealCookies,
          body: { challengeToken: legit.challengeToken, answer: legit.answer, scope: 'global' },
        }),
      )
      expect(legitVerify.status).toBe(200)

      // Once lockDurationMs elapses, the previously locked client can proceed again:
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const unlockedGate = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          headers: botHeaders,
          body: {},
        }),
      )
      expect(unlockedGate.status).toBe(200)

      storage.dispose()
    })

    it('prevents X-Forwarded-For spoofing bypass when trustProxy is false (default)', async () => {
      const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
      const handler = createCaptchaHandler({
        storage,
        // trustProxy defaults to false — req.ip is authoritative, XFF must be ignored.
        lifecycle: { maxAttempts: 2, lockDurationMs: 60_000 },
      })

      // Attacker connects from real IP `198.51.100.9`, rotating spoofed X-Forwarded-For every time.
      const r1 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '1.1.1.1' },
        }),
      )
      const g1 = (await r1.json()) as CaptchaRevealTokenResponse
      if (!g1.ok) throw new Error('unexpected')
      const rev1 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=reveal',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '1.1.1.1' },
          cookies: parseSetCookie(r1.headers.get('set-cookie')),
          body: { revealToken: g1.revealToken },
        }),
      )
      const iss1 = (await rev1.json()) as CaptchaIssueResponse
      if (!iss1.ok) throw new Error('unexpected')
      const c1 = parseSetCookie(rev1.headers.get('set-cookie'))
      const ans1 = (await decodeSession(c1[SESSION_COOKIE_NAME])).challenge!.answer

      await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '1.1.1.1' },
          cookies: c1,
          body: { challengeToken: iss1.challengeToken, answer: ans1 + 1, scope: 'global' },
        }),
      )

      // 2nd attempt with DIFFERENT spoofed X-Forwarded-For + dropped cookies:
      const r2 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '2.2.2.2' },
        }),
      )
      const g2 = (await r2.json()) as CaptchaRevealTokenResponse
      if (!g2.ok) throw new Error('unexpected')
      const rev2 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=reveal',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '2.2.2.2' },
          cookies: parseSetCookie(r2.headers.get('set-cookie')),
          body: { revealToken: g2.revealToken },
        }),
      )
      const iss2 = (await rev2.json()) as CaptchaIssueResponse
      if (!iss2.ok) throw new Error('unexpected')
      const c2 = parseSetCookie(rev2.headers.get('set-cookie'))
      const ans2 = (await decodeSession(c2[SESSION_COOKIE_NAME])).challenge!.answer

      const fail2 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          ip: '198.51.100.9',
          headers: { 'x-forwarded-for': '2.2.2.2' },
          cookies: c2,
          body: { challengeToken: iss2.challengeToken, answer: ans2 + 1, scope: 'global' },
        }),
      )
      expect(fail2.status).toBe(429)
      expect(await fail2.json()).toMatchObject({ error: 'SESSION_LOCKED' })

      storage.dispose()
    })
  })

  describe('Challenge issuance rate limiting & IP privacy', () => {
    it('enforces rateLimit per hashed client IP and never writes raw IPs to storage keys', async () => {
      vi.useFakeTimers()
      const seenKeys: string[] = []
      const baseStorage = createMemoryStorage({ cleanupIntervalMs: 0 })
      const inspectingStorage: CaptchaStorageAdapter = {
        get(k) {
          seenKeys.push(k)
          return baseStorage.get(k)
        },
        set(k, v, ttl) {
          seenKeys.push(k)
          return baseStorage.set(k, v, ttl)
        },
        setIfNotExists(k, v, ttl) {
          seenKeys.push(k)
          return baseStorage.setIfNotExists(k, v, ttl)
        },
        increment(k, ttl) {
          seenKeys.push(k)
          return baseStorage.increment(k, ttl)
        },
        delete(k) {
          seenKeys.push(k)
          return baseStorage.delete(k)
        },
      }

      const handler = createCaptchaHandler({
        storage: inspectingStorage,
        trustProxy: true,
        rateLimit: {
          windowMs: 60_000,
          maxRequests: 3,
        },
      })

      const rawIp = '203.0.113.195'
      const headers = { 'x-forwarded-for': rawIp }

      // Issue 3 challenges (dropping cookies every time so cookie reload limits aren't what stops it):
      for (let i = 0; i < 3; i++) {
        await issueRevealedChallenge(handler, headers)
      }

      // 4th challenge request within 60s must be rate-limited (429 RATE_LIMITED)!
      const gate4 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          headers,
        }),
      )
      const gate4Body = (await gate4.json()) as CaptchaRevealTokenResponse
      expect(gate4Body.ok).toBe(true)
      if (!gate4Body.ok) return

      const reveal4 = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=reveal',
          headers,
          cookies: parseSetCookie(gate4.headers.get('set-cookie')),
          body: { revealToken: gate4Body.revealToken },
        }),
      )
      expect(reveal4.status).toBe(429)
      const rlBody = await reveal4.json()
      expect(rlBody).toMatchObject({
        ok: false,
        error: 'RATE_LIMITED',
      })
      expect(rlBody.retryAfterMs).toBeGreaterThan(0)
      expect(rlBody.retryAfterMs).toBeLessThanOrEqual(60_000)

      // Different IP is still allowed:
      await expect(
        issueRevealedChallenge(handler, { 'x-forwarded-for': '198.51.100.44' }),
      ).resolves.toBeDefined()

      // Privacy invariant: raw IPs must NEVER appear in any storage key!
      expect(seenKeys.length).toBeGreaterThan(0)
      for (const key of seenKeys) {
        expect(key).not.toContain(rawIp)
        expect(key).not.toContain('198.51.100.44')
      }
      const rateLimitKeys = seenKeys.filter(k => k.startsWith('ratelimit:'))
      expect(rateLimitKeys.length).toBeGreaterThan(0)
      for (const key of rateLimitKeys) {
        expect(key).toMatch(/^ratelimit:[0-9a-f]{64}$/)
      }

      // After windowMs elapses, rate limit resets cleanly:
      vi.advanceTimersByTime(60_001)
      await expect(issueRevealedChallenge(handler, headers)).resolves.toBeDefined()

      baseStorage.dispose()
    })

    it('validates rateLimit config at handler construction', () => {
      const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
      expect(() =>
        createCaptchaHandler({
          rateLimit: { windowMs: 60_000, maxRequests: 5 },
        }),
      ).toThrow(/rateLimit requires a storage adapter/)

      expect(() =>
        createCaptchaHandler({
          storage,
          rateLimit: { windowMs: 0, maxRequests: 5 },
        }),
      ).toThrow(/windowMs/)

      expect(() =>
        createCaptchaHandler({
          storage,
          rateLimit: { windowMs: 60_000, maxRequests: 0 },
        }),
      ).toThrow(/maxRequests/)
      storage.dispose()
    })
  })

  describe('onStorageError resilience', () => {
    const brokenStorage: CaptchaStorageAdapter = {
      async get() {
        throw new Error('ECONNREFUSED redis:6379')
      },
      async set() {
        throw new Error('ECONNREFUSED redis:6379')
      },
      async setIfNotExists() {
        throw new Error('ECONNREFUSED redis:6379')
      },
      async increment() {
        throw new Error('ECONNREFUSED redis:6379')
      },
      async delete() {
        throw new Error('ECONNREFUSED redis:6379')
      },
    }

    it('defaults to fallback-stateless and invokes onError hook when storage throws', async () => {
      const loggedErrors: unknown[] = []
      const handler = createCaptchaHandler({
        storage: brokenStorage,
        trustProxy: true,
        rateLimit: { windowMs: 60_000, maxRequests: 5 },
        onError: err => loggedErrors.push(err),
      })

      const headers = { 'x-forwarded-for': '203.0.113.88' }
      const { challengeToken, revealCookies, answer } = await issueRevealedChallenge(
        handler,
        headers,
      )

      const verifyRes = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha',
          headers,
          cookies: revealCookies,
          body: { challengeToken, answer, scope: 'register' },
        }),
      )
      expect(verifyRes.status).toBe(200)
      const verifyBody = (await verifyRes.json()) as CaptchaVerifyResponse
      expect(verifyBody.ok).toBe(true)
      if (!verifyBody.ok) return

      const postVerifyCookie = parseSetCookie(verifyRes.headers.get('set-cookie'))[
        SESSION_COOKIE_NAME
      ]!
      nextCookieStore.set(SESSION_COOKIE_NAME, { value: postVerifyCookie })

      await expect(
        handler.verify(verifyBody.verificationToken, 'register', {
          req: { headers: new Headers(headers) },
        }),
      ).resolves.toBeUndefined()

      // Transient Redis errors were captured cleanly via `onError`.
      expect(loggedErrors.length).toBeGreaterThan(0)
      expect((loggedErrors[0] as Error).message).toContain('ECONNREFUSED')
    })

    it('rejects requests with 503 INTERNAL_ERROR when onStorageError is fail-closed', async () => {
      const loggedErrors: unknown[] = []
      const handler = createCaptchaHandler({
        storage: brokenStorage,
        trustProxy: true,
        onStorageError: 'fail-closed',
        onError: err => loggedErrors.push(err),
      })

      const res = await handler.POST(
        makeReq({
          url: 'http://localhost/api/captcha?action=gate',
          headers: { 'x-forwarded-for': '203.0.113.88' },
        }),
      )
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({
        ok: false,
        error: 'INTERNAL_ERROR',
      })
      expect(loggedErrors).toHaveLength(1)

      // Also verify `verifyCaptchaToken` throws CaptchaError(INTERNAL_ERROR, 503) in fail-closed mode:
      const { issueVerificationToken } = await import('../core/tokens.js')
      const jti = 'fc-jti'
      const tok = await issueVerificationToken(jti, 'global', 30)
      nextCookieStore.set(SESSION_COOKIE_NAME, {
        value: await encodeSession({
          v: 1,
          attempts: 0,
          reloads: 0,
          verification: { jti, scope: 'global', expiresAt: Date.now() + 30_000 },
        }),
      })

      let caught: unknown
      try {
        await verifyCaptchaToken(tok, 'global', {
          storage: brokenStorage,
          onStorageError: 'fail-closed',
        })
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(CaptchaError)
      expect(caught).toMatchObject({
        code: 'INTERNAL_ERROR',
        status: 503,
      })
    })
  })
})
