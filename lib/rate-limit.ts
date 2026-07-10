import { RateLimitInfo } from './types'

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

export interface RateLimitConfig {
  windowMs: number
  maxRequests: number
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 20,
}

export function checkRateLimit(
  identifier: string,
  config: RateLimitConfig = DEFAULT_RATE_LIMIT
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
