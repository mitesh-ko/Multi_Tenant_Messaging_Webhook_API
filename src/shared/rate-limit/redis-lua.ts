import type { Redis } from 'ioredis';
import { DateUtil } from '#shared/utils/date.util.js';

export interface TokenBucketResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  limit: number;
}

export interface RedisTokenBucketParams {
  key: string;
  capacity: number;
  refillPerSec: number;
  nowMs?: number;
}

/**
 * Atomic Redis token-bucket Lua script:
 * - Refills tokens based on elapsed time since last refill, capped at capacity
 * - Consumes 1 token when tokens >= 1
 * - Updates hash state and sets PEXPIRE TTL so idle keys expire cleanly
 * - Returns [allowed (1|0), remainingTokens (int), retryAfterSeconds (int), limit (int)]
 */
export const TOKEN_BUCKET_LUA_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerSec = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])

local bucket = redis.call('HMGET', key, 'tokens', 'lastRefillMs')
local tokens = tonumber(bucket[1])
local lastRefillMs = tonumber(bucket[2])

if tokens == nil or lastRefillMs == nil then
  tokens = capacity
  lastRefillMs = nowMs
else
  local elapsedSeconds = math.max(0, (nowMs - lastRefillMs) / 1000)
  tokens = math.min(capacity, tokens + (elapsedSeconds * refillPerSec))
  lastRefillMs = nowMs
end

local allowed = 0
local retryAfterSeconds = 0

if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  local deficit = 1 - tokens
  retryAfterSeconds = math.ceil(deficit / refillPerSec)
  if retryAfterSeconds < 1 then
    retryAfterSeconds = 1
  end
end

local ttlMs = math.max(1000, math.ceil((capacity / refillPerSec) * 1000) * 2)

redis.call('HSET', key, 'tokens', tostring(tokens), 'lastRefillMs', tostring(lastRefillMs))
redis.call('PEXPIRE', key, ttlMs)

return { allowed, math.max(0, math.floor(tokens)), retryAfterSeconds, capacity }
`;

export const consumeRedisTokenBucket = async (
  client: Redis,
  params: RedisTokenBucketParams
): Promise<TokenBucketResult> => {
  const nowMs = params.nowMs ?? DateUtil.toTimestamp();
  const rawResult = await client.eval(
    TOKEN_BUCKET_LUA_SCRIPT,
    1,
    params.key,
    String(params.capacity),
    String(params.refillPerSec),
    String(nowMs)
  );

  if (!Array.isArray(rawResult) || rawResult.length < 4) {
    throw new Error('Unexpected Redis Lua token bucket response');
  }

  return {
    allowed: Number(rawResult[0]) === 1,
    remaining: Math.max(0, Math.floor(Number(rawResult[1]))),
    retryAfterSeconds: Math.max(0, Math.ceil(Number(rawResult[2]))),
    limit: Math.max(1, Math.floor(Number(rawResult[3]))),
  };
};
