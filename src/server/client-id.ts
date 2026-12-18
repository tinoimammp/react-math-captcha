/**
 * Privacy-safe client identifier extraction and HMAC-SHA256 hashing.
 *
 * Security rules:
 *   1. Forwarded IP headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`)
 *      are ONLY read when `trustProxy: true` is explicitly configured; otherwise
 *      clients could spoof headers to evade lockouts or lock out other IPs.
 *   2. Raw client identifiers / IP addresses are hashed with HMAC-SHA256 keyed
 *      by the CAPTCHA secret before writing to Redis/KV so PII is never stored
 *      in plain text.
 */

import type { IncomingMessage } from 'node:http'
import { hmacSha256Hex } from '../core/crypto.js'

/** Maximum accepted raw identifier length to prevent oversized header abuse. */
const MAX_CLIENT_ID_LENGTH = 256

/**
 * Structural request shape accepted by `extractClientId`, covering Web `Request`,
 * Next.js `NextRequest`, Node `http.IncomingMessage`, and minimal test stubs.
 */
export interface CaptchaRequestLike {
  headers?:
    | { get(name: string): string | null }
    | Record<string, string | string[] | undefined>
  /** Direct client IP exposed by platforms such as `NextRequest.ip`. */
  ip?: string | undefined
  /** Node `http.IncomingMessage` TCP socket fallback. */
  socket?: { remoteAddress?: string | undefined } | null
}

function readHeader(req: CaptchaRequestLike, name: string): string | null {
  const headers = req.headers
  if (!headers) return null
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(n: string): string | null }).get(name)
  }
  const record = headers as Record<string, string | string[] | undefined>
  const direct = record[name] ?? record[name.toLowerCase()]
  if (typeof direct === 'string') return direct
  if (Array.isArray(direct) && typeof direct[0] === 'string') return direct[0]
  // Fallback case-insensitive scan for non-lowercased plain objects.
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === target) {
      if (typeof v === 'string') return v
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0]
    }
  }
  return null
}

function normalizeClientIdentifier(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  let cleaned = raw.trim()
  if (!cleaned || cleaned.length > MAX_CLIENT_ID_LENGTH) return null
  // Normalize IPv4-mapped IPv6 addresses (`::ffff:203.0.113.5` -> `203.0.113.5`).
  if (cleaned.toLowerCase().startsWith('::ffff:')) {
    cleaned = cleaned.slice(7)
  }
  return cleaned || null
}

export interface ExtractClientIdOptions {
  /**
   * Trust reverse-proxy headers (`x-forwarded-for`, `x-real-ip`, `cf-connecting-ip`).
   * Only enable when your app sits behind a trusted proxy that overwrites/strips
   * client-supplied forwarded headers. Defaults to `false`.
   */
  trustProxy?: boolean
}

/**
 * Default client identifier extractor.
 *
 * - When `trustProxy: true`, inspects `x-forwarded-for` (left-most client IP),
 *   `x-real-ip`, and `cf-connecting-ip` before falling back to `req.ip` / `req.socket.remoteAddress`.
 * - When `trustProxy` is `false` (default), ignores all forwarded HTTP headers
 *   and only reads trusted runtime fields (`req.ip` or `req.socket.remoteAddress`).
 */
export function extractClientId(
  req: CaptchaRequestLike,
  options: ExtractClientIdOptions = {},
): string | null {
  if (options.trustProxy) {
    const xff = readHeader(req, 'x-forwarded-for')
    if (xff) {
      const firstHop = xff.split(',')[0]
      const normalized = normalizeClientIdentifier(firstHop)
      if (normalized) return normalized
    }
    const realIp = normalizeClientIdentifier(readHeader(req, 'x-real-ip'))
    if (realIp) return realIp
    const cfIp = normalizeClientIdentifier(readHeader(req, 'cf-connecting-ip'))
    if (cfIp) return cfIp
  }

  const directIp = normalizeClientIdentifier(req.ip)
  if (directIp) return directIp

  const socketIp = normalizeClientIdentifier(req.socket?.remoteAddress)
  if (socketIp) return socketIp

  return null
}

/**
 * Hash a raw client identifier (such as an IP address) using HMAC-SHA256
 * keyed with the CAPTCHA secret so raw IPs are never stored in Redis/KV.
 */
export async function hashClientId(
  clientId: string,
  secret?: string,
): Promise<string> {
  return hmacSha256Hex(clientId, secret)
}

export interface ResolveClientKeyOptions {
  secret?: string
  trustProxy?: boolean
  getClientId?(req: Request | IncomingMessage): string | null | Promise<string | null>
}

/**
 * Resolve and HMAC-hash the client key for a request.
 * Returns `null` when no client identifier can be determined.
 */
export async function resolveHashedClientKey(
  req: CaptchaRequestLike,
  options: ResolveClientKeyOptions = {},
): Promise<string | null> {
  const rawId = options.getClientId
    ? await options.getClientId(req as unknown as Request | IncomingMessage)
    : extractClientId(req, { trustProxy: options.trustProxy })
  const normalized = normalizeClientIdentifier(rawId)
  if (!normalized) return null
  return hashClientId(normalized, options.secret)
}
