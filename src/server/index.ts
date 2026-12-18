export { createCaptchaHandler } from './handler.js'
export type { CreateCaptchaHandlerOptions, NextLikeRequest } from './handler.js'
export { verifyCaptchaToken } from './verify.js'
export type { VerifyOptions } from './verify.js'
export { CaptchaError } from '../core/errors.js'
export type { CaptchaErrorCode } from '../core/errors.js'

export {
  createMemoryStorage,
  createRedisStorage,
  createKvStorage,
  type CaptchaStorageAdapter,
  type CaptchaStorageIncrementResult,
  type StorageErrorStrategy,
  type CaptchaRateLimitConfig,
  type MemoryStorageOptions,
  type MemoryStorageAdapter,
  type RedisStorageOptions,
  type RedisDialect,
  type RedisClientLike,
  type IoRedisLike,
  type NodeRedisLike,
  type UpstashRedisLike,
  type KvStorageOptions,
  type KvNamespaceLike,
  type CloudflareKvNamespaceLike,
  type VercelKvNamespaceLike,
} from './storage/index.js'

export {
  extractClientId,
  hashClientId,
  type CaptchaRequestLike,
  type ExtractClientIdOptions,
} from './client-id.js'
