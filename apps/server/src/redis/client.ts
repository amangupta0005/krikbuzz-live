import { Redis } from "ioredis";
import { config } from "../config.js";
import { logger } from "../logger.js";

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

export const redisSub = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

redis.on("error", (err) => logger.error({ err }, "Redis client error"));
redisSub.on("error", (err) => logger.error({ err }, "Redis subscriber error"));

export function matchChannel(matchId: string): string {
  return `match:${matchId}:events`;
}

/**
 * Atomic sliding-window rate limiter in Redis using a ZSET.
 * Returns { allowed, remaining, retryAfterSec }.
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryAfterMs = window
  if oldest[2] then
    retryAfterMs = math.max(100, (tonumber(oldest[2]) + window) - now)
  end
  return {0, 0, retryAfterMs}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window + 1000)
return {1, limit - count - 1, 0}
`;

export async function checkSlidingWindowLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number }> {
  const now = Date.now();
  const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;
  const raw = (await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    key,
    String(now),
    String(windowMs),
    String(limit),
    member,
  )) as [number, number, number];

  const allowed = raw[0] === 1;
  const remaining = raw[1] ?? 0;
  const retryAfterSec = Math.ceil((raw[2] ?? 0) / 1000);
  return { allowed, remaining, retryAfterSec };
}
