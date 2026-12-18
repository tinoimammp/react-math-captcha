import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import {
  createMemoryStorage,
  createRedisStorage,
  createKvStorage,
  type IoRedisLike,
  type NodeRedisLike,
  type UpstashRedisLike,
  type CloudflareKvNamespaceLike,
  type VercelKvNamespaceLike,
} from './index.js'
import {
  extractClientId,
  hashClientId,
  resolveHashedClientKey,
} from '../client-id.js'

describe('createMemoryStorage', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stores, retrieves, deletes, and expires keys via lazy TTL checks', async () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage({ cleanupIntervalMs: 0 })

    await storage.set('k1', 'v1', 1_000)
    expect(await storage.get('k1')).toBe('v1')

    vi.advanceTimersByTime(999)
    expect(await storage.get('k1')).toBe('v1')

    vi.advanceTimersByTime(1)
    expect(await storage.get('k1')).toBeNull()

    await storage.set('k2', 'v2', 5_000)
    await storage.delete('k2')
    expect(await storage.get('k2')).toBeNull()
    storage.dispose()
  })

  it('implements atomic setIfNotExists with TTL expiry', async () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage({ cleanupIntervalMs: 0 })

    expect(await storage.setIfNotExists('jti-1', '1', 2_000)).toBe(true)
    expect(await storage.setIfNotExists('jti-1', '1', 2_000)).toBe(false)

    // Once expired, the same key can be claimed again.
    vi.advanceTimersByTime(2_001)
    expect(await storage.setIfNotExists('jti-1', '1', 2_000)).toBe(true)
    storage.dispose()
  })

  it('maintains fixed-window increment counters and resets after TTL', async () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage({ cleanupIntervalMs: 0 })
    const start = Date.now()

    const r1 = await storage.increment('ip:1', 10_000)
    expect(r1).toEqual({ count: 1, resetAt: start + 10_000 })

    vi.advanceTimersByTime(4_000)
    const r2 = await storage.increment('ip:1', 10_000)
    // Window resetAt must stay anchored to the initial window start.
    expect(r2).toEqual({ count: 2, resetAt: start + 10_000 })

    vi.advanceTimersByTime(6_001)
    const afterExpiry = Date.now()
    const r3 = await storage.increment('ip:1', 10_000)
    expect(r3).toEqual({ count: 1, resetAt: afterExpiry + 10_000 })
    storage.dispose()
  })

  it('enforces maxEntries by pruning expired keys first, then evicting oldest entries', async () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage({ maxEntries: 3, cleanupIntervalMs: 0 })

    await storage.set('short', '1', 500)
    await storage.set('keep-a', '2', 10_000)
    await storage.set('keep-b', '3', 10_000)
    expect(storage.size).toBe(3)

    // Advance past `short` TTL — inserting a 4th key should sweep `short`
    // rather than evicting `keep-a`.
    vi.advanceTimersByTime(600)
    await storage.set('keep-c', '4', 10_000)
    expect(storage.size).toBe(3)
    expect(await storage.get('short')).toBeNull()
    expect(await storage.get('keep-a')).toBe('2')
    expect(await storage.get('keep-b')).toBe('3')
    expect(await storage.get('keep-c')).toBe('4')

    // Now all 3 keys are live — inserting `keep-d` must evict the oldest (`keep-a`).
    await storage.set('keep-d', '5', 10_000)
    expect(storage.size).toBe(3)
    expect(await storage.get('keep-a')).toBeNull()
    expect(await storage.get('keep-b')).toBe('3')
    expect(await storage.get('keep-c')).toBe('4')
    expect(await storage.get('keep-d')).toBe('5')
    storage.dispose()
  })

  it('runs periodic background cleanup and calls .unref() on the interval timer', async () => {
    const unrefSpy = vi.fn()
    const origSetInterval = globalThis.setInterval
    let capturedCallback: (() => void) | null = null

    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((cb: () => void, ms?: number) => {
        capturedCallback = cb
        const handle = origSetInterval(cb, ms)
        return Object.assign(handle, { unref: unrefSpy })
      }) as unknown as typeof setInterval)

    try {
      const storage = createMemoryStorage({ cleanupIntervalMs: 5_000 })
      expect(unrefSpy).toHaveBeenCalledTimes(1)

      // Seed an entry with 1ms TTL, wait 5ms, then fire the sweep callback.
      await storage.set('ephemeral', 'val', 1)
      await new Promise(r => setTimeout(r, 10))
      expect(capturedCallback).not.toBeNull()
      capturedCallback!()
      expect(storage.size).toBe(0)

      storage.dispose()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })
})

describe('createRedisStorage', () => {
  it('supports ioredis positional SET PX NX dialect', async () => {
    const data = new Map<string, { val: string; px: number }>()
    const calls: unknown[][] = []

    const ioClient: IoRedisLike & { on: () => void } = {
      on: () => {},
      async get(key) {
        return data.get(key)?.val ?? null
      },
      async set(
        key: string,
        value: string,
        pxToken: 'PX',
        ttlMs: number,
        nxToken?: 'NX',
      ) {
        calls.push([key, value, pxToken, ttlMs, nxToken])
        if (nxToken === 'NX' && data.has(key)) return null
        data.set(key, { val: value, px: ttlMs })
        return 'OK'
      },
      async incr(key) {
        const cur = parseInt(data.get(key)?.val ?? '0', 10) + 1
        data.set(key, { val: String(cur), px: data.get(key)?.px ?? -1 })
        return cur
      },
      async pexpire(key, ttlMs) {
        const existing = data.get(key)
        if (existing) existing.px = ttlMs
        return 1
      },
      async pttl(key) {
        return data.get(key)?.px ?? -2
      },
      async del(...keys) {
        for (const k of keys) data.delete(k)
        return keys.length
      },
    }

    const storage = createRedisStorage(ioClient, { keyPrefix: 'test:' })

    await storage.set('a', 'hello', 5_000)
    expect(calls[0]).toEqual(['test:a', 'hello', 'PX', 5_000, undefined])
    expect(await storage.get('a')).toBe('hello')

    expect(await storage.setIfNotExists!('nx-key', '1', 3_000)).toBe(true)
    expect(await storage.setIfNotExists!('nx-key', '1', 3_000)).toBe(false)

    const inc1 = await storage.increment('counter', 10_000)
    const inc2 = await storage.increment('counter', 10_000)
    expect(inc1).toMatchObject({ count: 1 })
    expect(inc2).toMatchObject({ count: 2 })

    await storage.delete!('a')
    expect(await storage.get('a')).toBeNull()
  })

  it('supports node-redis v4/v5 options object ({ PX, NX }) and camelCase pExpire/pTTL', async () => {
    const data = new Map<string, { val: string; px: number }>()
    const setOptionsSeen: Array<{ PX?: number; NX?: true } | undefined> = []

    const nodeRedisClient: NodeRedisLike = {
      async get(key) {
        return data.get(key)?.val ?? null
      },
      async set(key, value, options) {
        setOptionsSeen.push(options)
        if (options?.NX && data.has(key)) return null
        data.set(key, { val: value, px: options?.PX ?? -1 })
        return 'OK'
      },
      async incr(key) {
        const cur = parseInt(data.get(key)?.val ?? '0', 10) + 1
        data.set(key, { val: String(cur), px: data.get(key)?.px ?? -1 })
        return cur
      },
      async pExpire(key, ttlMs) {
        const existing = data.get(key)
        if (existing) existing.px = ttlMs
        return true
      },
      async pTTL(key) {
        return data.get(key)?.px ?? -2
      },
      async del(key) {
        data.delete(key)
        return 1
      },
    }

    const storage = createRedisStorage(nodeRedisClient)

    await storage.set('session', 'val', 1_500)
    expect(setOptionsSeen[0]).toEqual({ PX: 1_500 })

    expect(await storage.setIfNotExists!('once', '1', 2_000)).toBe(true)
    expect(setOptionsSeen[1]).toEqual({ PX: 2_000, NX: true })
    expect(await storage.setIfNotExists!('once', '1', 2_000)).toBe(false)

    const inc = await storage.increment('hits', 5_000)
    expect(inc).toMatchObject({ count: 1 })
  })

  it('supports @upstash/redis lowercase ({ px, nx }), auto-parsed get(), and orphaned TTL self-healing', async () => {
    const data = new Map<string, { val: unknown; px: number }>()
    let pexpireCalls = 0

    const upstashClient: UpstashRedisLike = {
      async get(key) {
        // Simulate Upstash REST auto-deserializing numeric strings ("1" -> 1).
        const raw = data.get(key)?.val
        if (raw === '42') return 42
        return raw ?? null
      },
      async set(key, value, opts) {
        if (opts?.nx && data.has(key)) return null
        data.set(key, { val: value, px: opts?.px ?? -1 })
        return 'OK'
      },
      async incr(key) {
        const cur = Number(data.get(key)?.val ?? 0) + 1
        data.set(key, { val: cur, px: data.get(key)?.px ?? -1 })
        return cur
      },
      async pexpire(key, ms) {
        pexpireCalls++
        const existing = data.get(key)
        if (existing) existing.px = ms
        return 1
      },
      async pttl(key) {
        return data.get(key)?.px ?? -2
      },
      async del(...keys) {
        for (const k of keys) data.delete(k)
        return keys.length
      },
    }

    const storage = createRedisStorage(upstashClient)
    await storage.set('num', '42', 5_000)
    expect(await storage.get('num')).toBe('42')

    // Simulate an orphaned counter key in Redis with PTTL === -1 (missing expiry).
    data.set('rmc:orphaned', { val: 1, px: -1 })
    const healed = await storage.increment('orphaned', 8_000)
    expect(healed).toMatchObject({ count: 2 })
    expect(pexpireCalls).toBe(1)
    expect(data.get('rmc:orphaned')?.px).toBe(8_000)
  })
})

describe('createKvStorage', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('enforces exact sub-minute TTLs on Cloudflare Workers KV while sending expirationTtl >= 60', async () => {
    vi.useFakeTimers()
    const kvMap = new Map<string, string>()
    const putTtls: Array<number | undefined> = []

    const cfKv: CloudflareKvNamespaceLike = {
      async get(key) {
        return kvMap.get(key) ?? null
      },
      async put(key, value, options) {
        putTtls.push(options?.expirationTtl)
        kvMap.set(key, value)
      },
      async delete(key) {
        kvMap.delete(key)
      },
    }

    const storage = createKvStorage(cfKv)

    // Store with a 10-second TTL (< Cloudflare KV's 60s minimum).
    await storage.set('short-jti', '1', 10_000)
    expect(putTtls[0]).toBe(60)
    expect(await storage.get('short-jti')).toBe('1')

    // Concurrent setIfNotExists within the same isolate is serialized cleanly.
    const [c1, c2] = await Promise.all([
      storage.setIfNotExists!('concurrent-jti', '1', 10_000),
      storage.setIfNotExists!('concurrent-jti', '1', 10_000),
    ])
    expect([c1, c2].sort()).toEqual([false, true])

    // Even though Cloudflare KV still holds the raw record until 60s,
    // our envelope expires it strictly at 10s.
    vi.advanceTimersByTime(10_001)
    expect(await storage.get('short-jti')).toBeNull()
    expect(await storage.setIfNotExists!('short-jti', '1', 10_000)).toBe(true)

    const inc1 = await storage.increment('rl', 15_000)
    const inc2 = await storage.increment('rl', 15_000)
    expect(inc1).toMatchObject({ count: 1 })
    expect(inc2).toMatchObject({ count: 2 })
  })

  it('uses atomic operations when backed by a Vercel KV-style namespace', async () => {
    const store = new Map<string, string>()
    const vercelKv: VercelKvNamespaceLike = {
      async get(key) {
        return store.get(key) ?? null
      },
      async set(key, value, opts) {
        if (opts?.nx && store.has(key)) return null
        store.set(key, value)
        return 'OK'
      },
      async incr(key) {
        const next = parseInt(store.get(key) ?? '0', 10) + 1
        store.set(key, String(next))
        return next
      },
      async pexpire() {
        return 1
      },
      async del(...keys) {
        for (const k of keys) store.delete(k)
        return keys.length
      },
    }

    const storage = createKvStorage(vercelKv)
    expect(await storage.setIfNotExists!('v1', 'ok', 5_000)).toBe(true)
    expect(await storage.setIfNotExists!('v1', 'ok', 5_000)).toBe(false)
    expect(await storage.increment('cnt', 5_000)).toMatchObject({ count: 1 })
  })
})

describe('Client ID extraction & HMAC-SHA256 hashing', () => {
  beforeAll(() => {
    process.env.CAPTCHA_SECRET = '12345678901234567890123456789012'
  })

  it('ignores forwarded headers unless trustProxy: true is explicitly set', () => {
    const req = new Request('http://localhost/api/captcha', {
      headers: {
        'x-forwarded-for': '203.0.113.42, 10.0.0.1',
        'x-real-ip': '203.0.113.99',
      },
    })

    // Safe default: forwarded headers untrusted -> null
    expect(extractClientId(req)).toBeNull()
    expect(extractClientId(req, { trustProxy: false })).toBeNull()

    // Opt-in trustProxy: takes left-most client IP from X-Forwarded-For
    expect(extractClientId(req, { trustProxy: true })).toBe('203.0.113.42')
  })

  it('falls back to req.ip and socket.remoteAddress and normalizes ::ffff: prefix', () => {
    expect(
      extractClientId({
        headers: { 'x-forwarded-for': '1.2.3.4' },
        socket: { remoteAddress: '::ffff:192.0.2.15' },
      }),
    ).toBe('192.0.2.15')
  })

  it('hashes client IDs deterministically with HMAC-SHA256 keyed by secret', async () => {
    const h1 = await hashClientId('203.0.113.42', 'secret-alpha-1234567890')
    const h2 = await hashClientId('203.0.113.42', 'secret-alpha-1234567890')
    const hDifferentSecret = await hashClientId('203.0.113.42', 'secret-bravo-1234567890')

    expect(h1).toBe(h2)
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(h1).not.toBe(hDifferentSecret)
    expect(h1).not.toContain('203.0.113.42')

    const resolved = await resolveHashedClientKey(
      new Request('http://localhost/api/captcha', {
        headers: { 'cf-connecting-ip': '203.0.113.42' },
      }),
      { trustProxy: true, secret: 'secret-alpha-1234567890' },
    )
    expect(resolved).toBe(h1)
  })
})
