/**
 * Pluggable server-side storage adapter contract.
 *
 * Kept intentionally minimal and async so any backing store (in-memory Map,
 * ioredis, node-redis, @upstash/redis, Cloudflare Workers KV, Vercel KV, SQL,
 * or DynamoDB) can implement it without pulling runtime dependencies into
 * `react-math-captcha`.
 */

export interface CaptchaStorageIncrementResult {
  /** Updated counter value after incrementing by 1. */
  count: number
  /** Optional epoch ms when the counter window expires. */
  resetAt?: number
}

export interface CaptchaStorageAdapter {
  /** Read a string value by key, or `null` if absent / expired. */
  get(key: string): Promise<string | null>

  /** Store `value` under `key` with an expiration of `ttlMs` milliseconds. */
  set(key: string, value: string, ttlMs: number): Promise<void>

  /**
   * Atomically store `value` under `key` with `ttlMs` **only if** `key` does
   * not already exist (equivalent to Redis `SET key value PX ttlMs NX`).
   *
   * Returns `true` when the key was newly created, or `false` if it already
   * existed. When omitted by a custom adapter, the runtime falls back to an
   * in-process serialized `get` + `set`.
   */
  setIfNotExists?(key: string, value: string, ttlMs: number): Promise<boolean>

  /**
   * Atomically increment an integer counter stored at `key`.
   *
   * When `key` does not exist yet (new window), initializes the counter to `1`
   * with expiration `ttlMs`. May return either the numeric count directly or
   * `{ count, resetAt }`.
   */
  increment(key: string, ttlMs: number): Promise<CaptchaStorageIncrementResult | number>

  /** Remove `key` early, if supported by the store. */
  delete?(key: string): Promise<void>
}

/**
 * Behaviour when a storage operation throws (e.g. transient Redis network outage):
 *
 * - `'fallback-stateless'` (default): log via `onError` (if provided) and fall
 *   back to stateless encrypted-cookie enforcement so user sign-ups/logins stay up.
 * - `'fail-closed'`: log via `onError` and reject the request with
 *   `CaptchaError('INTERNAL_ERROR', ..., 503)`.
 */
export type StorageErrorStrategy = 'fallback-stateless' | 'fail-closed'

/**
 * Per-client challenge issuance rate limit configuration.
 */
export interface CaptchaRateLimitConfig {
  /** Fixed time window in milliseconds (e.g. `60_000` for 1 minute). */
  windowMs: number
  /** Maximum new challenges a single hashed client key may request per window. */
  maxRequests: number
}
