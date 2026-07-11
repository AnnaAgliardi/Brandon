import { Redis } from '@upstash/redis'
import { RateLimitInfo } from './types'

// Rate limiting with two backends:
//
// - Redis (Upstash REST) when UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//   are set. This is the correct backend on serverless hosts (Vercel), where
//   each function instance has its own memory and an in-memory limiter is
//   trivially bypassed by hitting different instances.
// - In-memory fallback otherwise (local dev, single-process deployments), and
//   whenever a Redis call fails, so rate limiting degrades instead of taking
//   requests down with it.

export interface RateLimitConfig {
  windowMs: number
  maxRequests: number
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 20,
}

// ---------------------------------------------------------------------------
// Redis backend (fixed window, one key per identifier per window)
// ---------------------------------------------------------------------------

let redisClient: Redis | null | undefined // undefined = not yet initialized

function getRedis(): Redis | null {
  if (redisClient !== undefined) return redisClient
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  redisClient = url && token ? new Redis({ url, token }) : null
  return redisClient
}

async function checkRateLimitRedis(
  redis: Redis,
  identifier: string,
  config: RateLimitConfig
): Promise<RateLimitInfo> {
  // Window-indexed keys: each window has its own counter, so no atomic
  // "set-if-absent expiry" dance is needed and stale keys expire on their own.
  const windowIndex = Math.floor(Date.now() / config.windowMs)
  const key = `ratelimit:${identifier}:${windowIndex}`

  const pipeline = redis.pipeline()
  pipeline.incr(key)
  pipeline.pexpire(key, config.windowMs)
  const [count] = await pipeline.exec<[number, number]>()

  return {
    limit: config.maxRequests,
    remaining: Math.max(0, config.maxRequests - count),
    reset: (windowIndex + 1) * config.windowMs,
  }
}

// ---------------------------------------------------------------------------
// In-memory backend (fallback)
// ---------------------------------------------------------------------------

interface RateLimitStore {
  [key: string]: {
    count: number
    resetTime: number
  }
}

const store: RateLimitStore = {}

// Sweep expired entries periodically so the store doesn't grow unbounded
// with identifiers that never return (entries are otherwise only cleaned up
// when the same identifier makes another request).
const SWEEP_INTERVAL_MS = 5 * 60 * 1000
let lastSweep = Date.now()

function sweepExpired(now: number) {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return
  lastSweep = now
  for (const key of Object.keys(store)) {
    if (store[key].resetTime < now) {
      delete store[key]
    }
  }
}

function checkRateLimitMemory(
  identifier: string,
  config: RateLimitConfig
): RateLimitInfo {
  const now = Date.now()
  const key = identifier

  sweepExpired(now)

  // Clean up expired entries
  if (store[key] && store[key].resetTime < now) {
    delete store[key]
  }

  // Initialize or get current limit info
  if (!store[key]) {
    store[key] = {
      count: 0,
      resetTime: now + config.windowMs,
    }
  }

  const limitInfo = store[key]

  // Increment count
  limitInfo.count++

  const remaining = Math.max(0, config.maxRequests - limitInfo.count)

  return {
    limit: config.maxRequests,
    remaining,
    reset: limitInfo.resetTime,
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function checkRateLimit(
  identifier: string,
  config: RateLimitConfig = DEFAULT_RATE_LIMIT
): Promise<RateLimitInfo> {
  const redis = getRedis()
  if (redis) {
    try {
      return await checkRateLimitRedis(redis, identifier, config)
    } catch (error) {
      console.error('Rate limit Redis error, falling back to in-memory:', error)
    }
  }
  return checkRateLimitMemory(identifier, config)
}

export function isRateLimited(info: RateLimitInfo): boolean {
  return info.remaining <= 0
}

export function getRateLimitHeaders(info: RateLimitInfo): Record<string, string> {
  return {
    'X-RateLimit-Limit': info.limit.toString(),
    'X-RateLimit-Remaining': info.remaining.toString(),
    'X-RateLimit-Reset': new Date(info.reset).toISOString(),
  }
}
