/**
 * Key-Value storage adapter compatible with Cloudflare Workers KV (`KVNamespace`)
 * and Vercel KV / generic KV namespaces.
 *
 * Trade-off note (Cloudflare Workers KV):
 *   Workers KV is an eventually-consistent edge store (writes propagate globally
 *   within ~60s and lacks native atomic `SET NX` or `INCR`). `createKvStorage`:
 *     1. Wraps values in a timestamped envelope (`expiresAt` in epoch ms) so
 *        sub-60s challenge/verification TTLs are enforced strictly on read while
 *        satisfying Workers KV's 60-second minimum `expirationTtl`.
 *     2. Serializes read-modify-write operations within the current Worker
 *        isolate, providing best-effort anti-replay and rate-limiting across POPs.
 *   For strict global atomic anti-replay across regions, prefer `createRedisStorage`
 *   (e.g. with Redis or `@upstash/redis`) or a Cloudflare Durable Object adapter.
 *
 *   When backed by a Vercel KV-compatible client exposing atomic `set(..., { nx })`
 *   and `incr` / `pexpire`, `createKvStorage` automatically uses the atomic ops.
 */

import type {
  CaptchaStorageAdapter,
  CaptchaStorageIncrementResult,
} from './types.js'

/** Structural match for Cloudflare Workers `KVNamespace`. */
export interface CloudflareKvNamespaceLike {
  get(key: string): Promise<string | null>
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>
  delete?(key: string): Promise<void>
}

/** Structural match for Vercel KV / generic `set`-based KV stores. */
export interface VercelKvNamespaceLike {
  get(key: string): Promise<unknown>
  set(
    key: string,
    value: string,
    options?: { px?: number; nx?: true },
  ): Promise<unknown>
  del?(...keys: string[]): Promise<unknown>
  delete?(key: string): Promise<void>
  incr?(key: string): Promise<number>
  pexpire?(key: string, ttlMs: number): Promise<unknown>
  pttl?(key: string): Promise<number>
}

export type KvNamespaceLike = CloudflareKvNamespaceLike | VercelKvNamespaceLike

export interface KvStorageOptions {
  /** Prefix prepended to all keys stored in KV. Defaults to `"rmc:"`. */
  keyPrefix?: string
  /**
   * Minimum `expirationTtl` (in seconds) sent to `put()`-style KV namespaces.
   * Cloudflare Workers KV rejects values under `60`. Defaults to `60`.
   * Exact sub-minute expiry is still enforced via an internal timestamp envelope.
   */
  minExpirationTtlSec?: number
}

interface KvEnvelope {
  __rmcKv: 1
  v: string
  e: number
}

function encodeEnvelope(value: string, expiresAt: number): string {
  const env: KvEnvelope = { __rmcKv: 1, v: value, e: expiresAt }
  return JSON.stringify(env)
}

function decodeEnvelope(raw: unknown, now: number): { value: string; expiresAt?: number } | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'object') {
    const candidate = raw as Partial<KvEnvelope>
    if (candidate.__rmcKv === 1 && typeof candidate.v === 'string' && typeof candidate.e === 'number') {
      if (candidate.e <= now) return null
      return { value: candidate.v, expiresAt: candidate.e }
    }
    return { value: JSON.stringify(raw) }
  }
  if (typeof raw !== 'string') {
    return { value: String(raw) }
  }
  if (raw.startsWith('{"__rmcKv":1,')) {
    try {
      const parsed = JSON.parse(raw) as Partial<KvEnvelope>
      if (parsed.__rmcKv === 1 && typeof parsed.v === 'string' && typeof parsed.e === 'number') {
        if (parsed.e <= now) return null
        return { value: parsed.v, expiresAt: parsed.e }
      }
    } catch {
      // Fall through and treat as raw string value.
    }
  }
  return { value: raw }
}

export function createKvStorage(
  kvNamespace: KvNamespaceLike,
  options: KvStorageOptions = {},
): CaptchaStorageAdapter {
  const prefix = options.keyPrefix ?? 'rmc:'
  const minTtlSec = options.minExpirationTtlSec ?? 60

  const raw = kvNamespace as {
    get(key: string): Promise<unknown>
    put?: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>
    set?: (key: string, value: string, options?: { px?: number; nx?: true }) => Promise<unknown>
    delete?: (key: string) => Promise<void>
    del?: (key: string) => Promise<unknown>
    incr?: (key: string) => Promise<number>
    pexpire?: (key: string, ttlMs: number) => Promise<unknown>
    pttl?: (key: string) => Promise<number>
  }

  const hasAtomicRedisOps
    = typeof raw.set === 'function'
    && typeof raw.incr === 'function'
    && typeof raw.pexpire === 'function'

  // Serialize non-atomic read-modify-write operations per key within the isolate.
  const inFlight = new Map<string, Promise<unknown>>()
  async function withKeyLock<T>(fullKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = inFlight.get(fullKey) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    inFlight.set(fullKey, next)
    try {
      return await next
    } finally {
      if (inFlight.get(fullKey) === next) {
        inFlight.delete(fullKey)
      }
    }
  }

  async function deleteRaw(fullKey: string): Promise<void> {
    if (typeof raw.delete === 'function') {
      await raw.delete(fullKey)
    } else if (typeof raw.del === 'function') {
      await raw.del(fullKey)
    }
  }

  async function writeEnvelope(fullKey: string, value: string, expiresAt: number, now: number): Promise<void> {
    const remainingMs = expiresAt - now
    if (remainingMs <= 0) {
      await deleteRaw(fullKey)
      return
    }
    const encoded = encodeEnvelope(value, expiresAt)
    if (typeof raw.put === 'function') {
      const expirationTtl = Math.max(minTtlSec, Math.ceil(remainingMs / 1000))
      await raw.put(fullKey, encoded, { expirationTtl })
    } else if (typeof raw.set === 'function') {
      await raw.set(fullKey, encoded, { px: Math.max(1, Math.ceil(remainingMs)) })
    }
  }

  return {
    async get(key: string): Promise<string | null> {
      const fullKey = prefix + key
      const val = await raw.get(fullKey)
      if (hasAtomicRedisOps) {
        if (val === null || val === undefined) return null
        if (typeof val === 'string') return val
        if (typeof val === 'number' || typeof val === 'boolean') return String(val)
        return JSON.stringify(val)
      }
      const decoded = decodeEnvelope(val, Date.now())
      return decoded ? decoded.value : null
    },

    async set(key: string, value: string, ttlMs: number): Promise<void> {
      const fullKey = prefix + key
      if (ttlMs <= 0) {
        await deleteRaw(fullKey)
        return
      }
      if (hasAtomicRedisOps && typeof raw.set === 'function') {
        await raw.set(fullKey, value, { px: Math.max(1, Math.ceil(ttlMs)) })
        return
      }
      const now = Date.now()
      await writeEnvelope(fullKey, value, now + Math.ceil(ttlMs), now)
    },

    async setIfNotExists(key: string, value: string, ttlMs: number): Promise<boolean> {
      if (ttlMs <= 0) return false
      const fullKey = prefix + key
      const px = Math.max(1, Math.ceil(ttlMs))

      if (hasAtomicRedisOps && typeof raw.set === 'function') {
        const res = await raw.set(fullKey, value, { px, nx: true })
        return res === 'OK' || res === true
      }

      return withKeyLock(fullKey, async () => {
        const now = Date.now()
        const existing = decodeEnvelope(await raw.get(fullKey), now)
        if (existing !== null) {
          return false
        }
        await writeEnvelope(fullKey, value, now + px, now)
        return true
      })
    },

    async increment(key: string, ttlMs: number): Promise<CaptchaStorageIncrementResult> {
      const fullKey = prefix + key
      const px = Math.max(1, Math.ceil(ttlMs))

      if (hasAtomicRedisOps && typeof raw.incr === 'function' && typeof raw.pexpire === 'function') {
        const now = Date.now()
        const count = await raw.incr(fullKey)
        if (count === 1 && ttlMs > 0) {
          await raw.pexpire(fullKey, px)
          return { count, resetAt: now + px }
        }
        if (typeof raw.pttl === 'function') {
          const remaining = await raw.pttl(fullKey)
          if (remaining === -1 && ttlMs > 0) {
            await raw.pexpire(fullKey, px)
            return { count, resetAt: now + px }
          }
          if (remaining > 0) {
            return { count, resetAt: now + remaining }
          }
        }
        return { count }
      }

      return withKeyLock(fullKey, async () => {
        const now = Date.now()
        const existing = decodeEnvelope(await raw.get(fullKey), now)
        if (existing !== null) {
          const parsed = parseInt(existing.value, 10)
          const count = (Number.isNaN(parsed) ? 0 : parsed) + 1
          const expiresAt = existing.expiresAt ?? now + px
          await writeEnvelope(fullKey, String(count), expiresAt, now)
          return { count, resetAt: expiresAt }
        }
        if (ttlMs <= 0) {
          return { count: 1, resetAt: now }
        }
        const expiresAt = now + px
        await writeEnvelope(fullKey, '1', expiresAt, now)
        return { count: 1, resetAt: expiresAt }
      })
    },

    async delete(key: string): Promise<void> {
      await deleteRaw(prefix + key)
    },
  }
}
