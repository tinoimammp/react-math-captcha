/**
 * Internal execution helpers shared by `createCaptchaHandler` and
 * `verifyCaptchaToken`:
 *   - Resilient storage execution (`onStorageError` + `onError`)
 *   - Atomic `setIfNotExists` with per-key serialized fallback when a custom
 *     adapter omits `setIfNotExists`
 *   - Increment result normalization
 */

import { CaptchaError } from '../../core/errors.js'
import type {
  CaptchaStorageAdapter,
  CaptchaStorageIncrementResult,
  StorageErrorStrategy,
} from './types.js'

export interface StorageRuntimeConfig {
  storage?: CaptchaStorageAdapter
  /** Defaults to `'fallback-stateless'`. */
  onStorageError?: StorageErrorStrategy
  /** Optional hook invoked whenever a storage operation throws. */
  onError?: (err: unknown) => void
}

export type StorageOpOutcome<T> =
  | { available: false }
  | { available: true; value: T }

/**
 * Run a storage callback with `onStorageError` resilience.
 *
 * - If `config.storage` is undefined, immediately returns `{ available: false }`.
 * - If the callback throws:
 *   * Invokes `config.onError?.(err)` safely.
 *   * When `onStorageError === 'fail-closed'`, throws `CaptchaError('INTERNAL_ERROR', ..., 503)`.
 *   * Otherwise (`'fallback-stateless'`, default), returns `{ available: false }`.
 */
export async function runStorageOp<T>(
  config: StorageRuntimeConfig,
  fn: (storage: CaptchaStorageAdapter) => Promise<T>,
): Promise<StorageOpOutcome<T>> {
  if (!config.storage) {
    return { available: false }
  }
  try {
    const value = await fn(config.storage)
    return { available: true, value }
  } catch (err) {
    if (config.onError) {
      try {
        config.onError(err)
      } catch {
        // Never allow a logging callback failure to mask or crash the request.
      }
    }
    if (config.onStorageError === 'fail-closed') {
      if (err instanceof CaptchaError) throw err
      throw new CaptchaError('INTERNAL_ERROR', 'Captcha storage unavailable', 503)
    }
    return { available: false }
  }
}

// Per-key lock used only when a custom adapter does not implement `setIfNotExists`.
const fallbackLocks = new Map<string, Promise<unknown>>()

/**
 * Atomically claim `key` for `ttlMs`. Uses `storage.setIfNotExists` when
 * available, otherwise falls back to an in-process serialized `get` + `set`.
 */
export async function claimKeyOnce(
  storage: CaptchaStorageAdapter,
  key: string,
  ttlMs: number,
  value = '1',
): Promise<boolean> {
  const effectiveTtl = Math.max(1, Math.ceil(ttlMs))
  if (typeof storage.setIfNotExists === 'function') {
    return storage.setIfNotExists(key, value, effectiveTtl)
  }

  const prev = fallbackLocks.get(key) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(async () => {
    const existing = await storage.get(key)
    if (existing !== null) return false
    await storage.set(key, value, effectiveTtl)
    return true
  })
  fallbackLocks.set(key, next)
  try {
    return await next
  } finally {
    if (fallbackLocks.get(key) === next) {
      fallbackLocks.delete(key)
    }
  }
}

export function normalizeIncrement(
  result: CaptchaStorageIncrementResult | number,
  now: number,
  windowMs: number,
): { count: number; resetAt: number } {
  if (typeof result === 'number') {
    return { count: result, resetAt: now + windowMs }
  }
  return {
    count: result.count,
    resetAt: result.resetAt ?? now + windowMs,
  }
}
