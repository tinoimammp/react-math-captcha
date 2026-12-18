/**
 * Lightweight in-memory storage adapter for single-instance servers and tests.
 *
 * Features:
 *   - Lazy TTL expiration on every read/write
 *   - Bounded capacity (`maxEntries`) — sweeps expired entries first, then
 *     evicts oldest entries (FIFO/LRU-insertion order) so memory cannot grow unbounded
 *   - Periodic background sweep (`cleanupIntervalMs`) calling `.unref?.()` so
 *     Node.js processes and test runners exit cleanly without dangling handles
 */

import type {
  CaptchaStorageAdapter,
  CaptchaStorageIncrementResult,
} from './types.js'

export interface MemoryStorageOptions {
  /** Maximum keys retained in memory before evicting expired/oldest entries. Defaults to `10_000`. */
  maxEntries?: number
  /**
   * Background sweep interval in milliseconds. Defaults to `60_000` (1 min).
   * Pass `0` to disable periodic sweeping and rely solely on lazy expiration.
   */
  cleanupIntervalMs?: number
  /** Optional prefix prepended to every key. Defaults to `""`. */
  keyPrefix?: string
}

export interface MemoryStorageAdapter extends CaptchaStorageAdapter {
  setIfNotExists(key: string, value: string, ttlMs: number): Promise<boolean>
  delete(key: string): Promise<void>
  /** Number of currently stored entries (sweeps expired entries first). */
  readonly size: number
  /** Stop the periodic cleanup timer and clear internal timer references. */
  dispose(): void
}

interface MemoryEntry {
  value: string
  expiresAt: number
}

const DEFAULT_MAX_ENTRIES = 10_000
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000

export function createMemoryStorage(
  options: MemoryStorageOptions = {},
): MemoryStorageAdapter {
  const maxEntries
    = options.maxEntries !== undefined && options.maxEntries >= 1
      ? Math.floor(options.maxEntries)
      : DEFAULT_MAX_ENTRIES
  const cleanupIntervalMs
    = options.cleanupIntervalMs !== undefined
      ? options.cleanupIntervalMs
      : DEFAULT_CLEANUP_INTERVAL_MS
  const prefix = options.keyPrefix ?? ''

  const store = new Map<string, MemoryEntry>()
  let timer: ReturnType<typeof setInterval> | null = null

  function pruneExpired(now: number): void {
    for (const [k, entry] of store) {
      if (entry.expiresAt <= now) {
        store.delete(k)
      }
    }
  }

  function ensureCapacityForNewKey(now: number): void {
    if (store.size < maxEntries) return
    pruneExpired(now)
    while (store.size >= maxEntries) {
      const oldest = store.keys().next()
      if (oldest.done) break
      store.delete(oldest.value)
    }
  }

  function getActiveEntry(fullKey: string, now: number): MemoryEntry | undefined {
    const entry = store.get(fullKey)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      store.delete(fullKey)
      return undefined
    }
    return entry
  }

  if (cleanupIntervalMs > 0) {
    timer = setInterval(() => {
      pruneExpired(Date.now())
    }, cleanupIntervalMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  return {
    get size(): number {
      pruneExpired(Date.now())
      return store.size
    },

    dispose(): void {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },

    async get(key: string): Promise<string | null> {
      const entry = getActiveEntry(prefix + key, Date.now())
      return entry ? entry.value : null
    },

    async set(key: string, value: string, ttlMs: number): Promise<void> {
      const fullKey = prefix + key
      if (ttlMs <= 0) {
        store.delete(fullKey)
        return
      }
      const now = Date.now()
      if (!store.has(fullKey)) {
        ensureCapacityForNewKey(now)
      } else {
        // Delete first so re-insertion moves the key to the end of Map iteration order.
        store.delete(fullKey)
      }
      store.set(fullKey, {
        value,
        expiresAt: now + Math.ceil(ttlMs),
      })
    },

    async setIfNotExists(key: string, value: string, ttlMs: number): Promise<boolean> {
      const fullKey = prefix + key
      const now = Date.now()
      if (getActiveEntry(fullKey, now) !== undefined) {
        return false
      }
      if (ttlMs <= 0) {
        return false
      }
      ensureCapacityForNewKey(now)
      store.set(fullKey, {
        value,
        expiresAt: now + Math.ceil(ttlMs),
      })
      return true
    },

    async increment(key: string, ttlMs: number): Promise<CaptchaStorageIncrementResult> {
      const fullKey = prefix + key
      const now = Date.now()
      const existing = getActiveEntry(fullKey, now)

      if (existing !== undefined) {
        const parsed = parseInt(existing.value, 10)
        const count = (Number.isNaN(parsed) ? 0 : parsed) + 1
        existing.value = String(count)
        return { count, resetAt: existing.expiresAt }
      }

      if (ttlMs <= 0) {
        return { count: 1, resetAt: now }
      }

      ensureCapacityForNewKey(now)
      const expiresAt = now + Math.ceil(ttlMs)
      store.set(fullKey, {
        value: '1',
        expiresAt,
      })
      return { count: 1, resetAt: expiresAt }
    },

    async delete(key: string): Promise<void> {
      store.delete(prefix + key)
    },
  }
}
