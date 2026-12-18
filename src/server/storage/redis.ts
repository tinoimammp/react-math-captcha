/**
 * Structural Redis storage adapter.
 *
 * Compatible out of the box with:
 *   - `ioredis`        (positional `'PX', ttlMs, 'NX'`)
 *   - `redis` v4 / v5  (`node-redis` options `{ PX: ttlMs, NX: true }`, `pExpire`, `pTTL`)
 *   - `@upstash/redis` (options `{ px: ttlMs, nx: true }`, auto-deserialized `.get()`)
 *
 * Zero runtime imports — uses structural TypeScript interfaces only.
 */

import type {
  CaptchaStorageAdapter,
  CaptchaStorageIncrementResult,
} from './types.js'

/** Structural match for `ioredis` (`Redis` / `Cluster`). */
export interface IoRedisLike {
  get(key: string): Promise<string | null>
  set: {
    (key: string, value: string, pxToken: 'PX', ttlMs: number): Promise<unknown>
    (key: string, value: string, pxToken: 'PX', ttlMs: number, nxToken: 'NX'): Promise<unknown>
  }
  incr(key: string): Promise<number>
  pexpire(key: string, ttlMs: number): Promise<unknown>
  pttl?(key: string): Promise<number>
  del?(...keys: string[]): Promise<unknown>
}

/** Structural match for `redis` (`node-redis` v4 / v5). */
export interface NodeRedisLike {
  get(key: string): Promise<string | null>
  set(
    key: string,
    value: string,
    options?: { PX?: number; NX?: true },
  ): Promise<unknown>
  incr(key: string): Promise<number>
  pExpire(key: string, ttlMs: number): Promise<unknown>
  pTTL?(key: string): Promise<number>
  del?(key: string): Promise<unknown>
}

/** Structural match for `@upstash/redis` (and `@vercel/kv`). */
export interface UpstashRedisLike {
  get(key: string): Promise<unknown>
  set(
    key: string,
    value: string,
    opts?: { px?: number; nx?: true },
  ): Promise<unknown>
  incr(key: string): Promise<number>
  pexpire(key: string, milliseconds: number): Promise<unknown>
  pttl?(key: string): Promise<number>
  del?(...keys: string[]): Promise<unknown>
}

export type RedisClientLike = IoRedisLike | NodeRedisLike | UpstashRedisLike

export type RedisDialect = 'auto' | 'ioredis' | 'node-redis' | 'upstash'

export interface RedisStorageOptions {
  /** Prefix prepended to all keys stored in Redis. Defaults to `"rmc:"`. */
  keyPrefix?: string
  /**
   * Override automatic client dialect detection (`'ioredis'`, `'node-redis'`,
   * or `'upstash'`). Defaults to `'auto'`.
   */
  dialect?: RedisDialect
}

interface InternalRedisShape {
  get(key: string): Promise<unknown>
  set(...args: unknown[]): Promise<unknown>
  incr(key: string): Promise<number>
  pexpire?: (key: string, ttlMs: number) => Promise<unknown>
  pExpire?: (key: string, ttlMs: number) => Promise<unknown>
  pttl?: (key: string) => Promise<number>
  pTTL?: (key: string) => Promise<number>
  del?: (key: string) => Promise<unknown>
  // Runtime markers used for dialect detection:
  pSetEx?: unknown
  sendCommand?: unknown
  on?: unknown
  call?: unknown
  defineCommand?: unknown
}

function detectDialect(client: InternalRedisShape): Exclude<RedisDialect, 'auto'> {
  if (
    typeof client.pExpire === 'function'
    || typeof client.pTTL === 'function'
    || typeof client.pSetEx === 'function'
    || typeof client.sendCommand === 'function'
  ) {
    return 'node-redis'
  }
  if (
    typeof client.on === 'function'
    || typeof client.call === 'function'
    || typeof client.defineCommand === 'function'
    || client.set.length >= 4
  ) {
    return 'ioredis'
  }
  return 'upstash'
}

export function createRedisStorage(
  client: RedisClientLike,
  options: RedisStorageOptions = {},
): CaptchaStorageAdapter {
  const prefix = options.keyPrefix ?? 'rmc:'
  const raw = client as unknown as InternalRedisShape
  const dialect
    = options.dialect && options.dialect !== 'auto'
      ? options.dialect
      : detectDialect(raw)

  async function setPexpire(fullKey: string, px: number): Promise<void> {
    if (typeof raw.pExpire === 'function') {
      await raw.pExpire(fullKey, px)
    } else if (typeof raw.pexpire === 'function') {
      await raw.pexpire(fullKey, px)
    }
  }

  async function getPttl(fullKey: string): Promise<number | null> {
    if (typeof raw.pTTL === 'function') {
      return await raw.pTTL(fullKey)
    }
    if (typeof raw.pttl === 'function') {
      return await raw.pttl(fullKey)
    }
    return null
  }

  return {
    async get(key: string): Promise<string | null> {
      const val = await raw.get(prefix + key)
      if (val === null || val === undefined) return null
      if (typeof val === 'string') return val
      // @upstash/redis auto-parses JSON primitives (e.g. "1" -> 1).
      if (typeof val === 'number' || typeof val === 'boolean') return String(val)
      return JSON.stringify(val)
    },

    async set(key: string, value: string, ttlMs: number): Promise<void> {
      const fullKey = prefix + key
      if (ttlMs <= 0) {
        if (typeof raw.del === 'function') {
          await raw.del(fullKey)
        }
        return
      }
      const px = Math.max(1, Math.ceil(ttlMs))
      if (dialect === 'ioredis') {
        await raw.set(fullKey, value, 'PX', px)
      } else if (dialect === 'node-redis') {
        await raw.set(fullKey, value, { PX: px })
      } else {
        await raw.set(fullKey, value, { px })
      }
    },

    async setIfNotExists(key: string, value: string, ttlMs: number): Promise<boolean> {
      if (ttlMs <= 0) return false
      const fullKey = prefix + key
      const px = Math.max(1, Math.ceil(ttlMs))
      let res: unknown
      if (dialect === 'ioredis') {
        res = await raw.set(fullKey, value, 'PX', px, 'NX')
      } else if (dialect === 'node-redis') {
        res = await raw.set(fullKey, value, { PX: px, NX: true })
      } else {
        res = await raw.set(fullKey, value, { px, nx: true })
      }
      return res === 'OK' || res === true
    },

    async increment(key: string, ttlMs: number): Promise<CaptchaStorageIncrementResult> {
      const fullKey = prefix + key
      const now = Date.now()
      const px = Math.max(1, Math.ceil(ttlMs))
      const count = await raw.incr(fullKey)

      if (count === 1) {
        if (ttlMs > 0) {
          await setPexpire(fullKey, px)
        }
        return { count, resetAt: now + (ttlMs > 0 ? px : 0) }
      }

      const remaining = await getPttl(fullKey)
      if (remaining === -1 && ttlMs > 0) {
        // Self-heal if a prior request crashed between INCR and PEXPIRE.
        await setPexpire(fullKey, px)
        return { count, resetAt: now + px }
      }
      if (typeof remaining === 'number' && remaining > 0) {
        return { count, resetAt: now + remaining }
      }
      return { count }
    },

    async delete(key: string): Promise<void> {
      if (typeof raw.del === 'function') {
        await raw.del(prefix + key)
      }
    },
  }
}
