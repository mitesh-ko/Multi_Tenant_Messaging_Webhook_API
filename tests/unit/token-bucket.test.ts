import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import { RedisManager } from '#config/redis.config.js';
import {
  MemoryTokenBucketStore,
  TOKEN_BUCKET_LUA_SCRIPT,
  TokenBucketLimiter,
} from '#shared/rate-limit/index.js';

describe('Token Bucket Rate Limiter (Unit Tests)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('MemoryTokenBucketStore', () => {
    it('consumes burst up to capacity, tracks remaining, and rejects when empty', () => {
      const nowMs = 1_000_000;
      const store = new MemoryTokenBucketStore(() => nowMs);

      expect(store.consume('tenant:a', 3, 0.5)).toEqual({
        allowed: true,
        remaining: 2,
        retryAfterSeconds: 0,
        limit: 3,
      });
      expect(store.consume('tenant:a', 3, 0.5)).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 3,
      });
      expect(store.consume('tenant:a', 3, 0.5)).toEqual({
        allowed: true,
        remaining: 0,
        retryAfterSeconds: 0,
        limit: 3,
      });

      const rejected = store.consume('tenant:a', 3, 0.5);
      expect(rejected).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 2,
        limit: 3,
      });
      expect(Number.isInteger(rejected.retryAfterSeconds)).toBe(true);
      expect(rejected.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    });

    it('refills proportionally over elapsed time and caps at capacity using fake timers', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-16T08:00:00.000Z'));

      const store = new MemoryTokenBucketStore();

      // Exhaust capacity of 4 tokens (refill rate = 2 tokens/sec -> 1 token every 500ms)
      for (let i = 0; i < 4; i++) {
        const res = store.consume('tenant:a', 4, 2);
        expect(res.allowed).toBe(true);
        expect(res.remaining).toBe(3 - i);
      }
      expect(store.consume('tenant:a', 4, 2).allowed).toBe(false);

      // After 250ms: 0.5 tokens refilled -> still below 1 token
      vi.advanceTimersByTime(250);
      const partial = store.consume('tenant:a', 4, 2);
      expect(partial).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 1,
        limit: 4,
      });

      // After another 250ms (500ms total): 1.0 token available -> allowed with 0 remaining
      vi.advanceTimersByTime(250);
      expect(store.consume('tenant:a', 4, 2)).toEqual({
        allowed: true,
        remaining: 0,
        retryAfterSeconds: 0,
        limit: 4,
      });

      // Long idle period must cap tokens at capacity (4)
      vi.advanceTimersByTime(60_000);
      expect(store.consume('tenant:a', 4, 2)).toEqual({
        allowed: true,
        remaining: 3,
        retryAfterSeconds: 0,
        limit: 4,
      });
    });

    it('isolates separate keys and handles backward clock skew and clear()', () => {
      let nowMs = 10_000;
      const store = new MemoryTokenBucketStore(() => nowMs);

      expect(store.consume('tenant:a', 2, 1).remaining).toBe(1);
      expect(store.consume('tenant:a', 2, 1).remaining).toBe(0);
      expect(store.consume('tenant:a', 2, 1).allowed).toBe(false);

      // Different key still has full capacity
      expect(store.consume('tenant:b', 2, 1)).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });

      // Backward clock skew does not grant or produce negative tokens
      nowMs = 5_000;
      expect(store.consume('tenant:a', 2, 1)).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 1,
        limit: 2,
      });

      store.clear();
      expect(store.consume('tenant:a', 2, 1)).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });
    });

    it('expires idle buckets after ttlMs using fake timers', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-16T08:00:00.000Z'));

      const store = new MemoryTokenBucketStore(undefined, 2);

      // Exhaust active-key (ttlMs = max(60_000, (10 / 0.05) * 1000 * 2) = 400_000ms)
      for (let i = 0; i < 10; i++) {
        expect(store.consume('active-key', 10, 0.05).allowed).toBe(true);
      }
      expect(store.consume('active-key', 10, 0.05).allowed).toBe(false);

      // Add idle-key 10s later (ttlMs = max(60_000, (2 / 1) * 1000 * 2) = 60_000ms -> expires at +70s)
      vi.advanceTimersByTime(10_000);
      expect(store.consume('idle-key', 2, 1)).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });

      // Advance 60_000ms so idle-key has expired while active-key is still within its 400_000ms TTL
      vi.advanceTimersByTime(60_000);

      // Inserting a new key prunes expired idle-key instead of evicting the older active-key
      expect(store.consume('new-key', 2, 1).allowed).toBe(true);

      // active-key retained its refilled tokens (70s * 0.05 = 3.5 tokens -> 2.5 remaining -> 2)
      // rather than being evicted and reset to capacity (remaining: 9)
      expect(store.consume('active-key', 10, 0.05)).toEqual({
        allowed: true,
        remaining: 2,
        retryAfterSeconds: 0,
        limit: 10,
      });

      // Re-consuming an expired idle bucket starts fresh at full capacity
      vi.advanceTimersByTime(400_000);
      expect(store.consume('idle-key', 2, 1)).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });
    });

    it('evicts the oldest entry when exceeding maxEntries and refreshes recency on access', () => {
      const nowMs = 1_000;
      const store = new MemoryTokenBucketStore(() => nowMs, 2);

      // Populate k1 and k2 (capacity 3, 2 remaining -> 1 remaining)
      expect(store.consume('k1', 3, 0.01).remaining).toBe(2);
      expect(store.consume('k1', 3, 0.01).remaining).toBe(1);
      expect(store.consume('k2', 3, 0.01).remaining).toBe(2);
      expect(store.consume('k2', 3, 0.01).remaining).toBe(1);

      // Adding k3 exceeds maxEntries (2) and evicts oldest entry (k1)
      expect(store.consume('k3', 3, 0.01).remaining).toBe(2);

      // k2 was not evicted and also gets refreshed as most recently used
      expect(store.consume('k2', 3, 0.01).remaining).toBe(0);

      // k1 was evicted, so it restarts at full capacity (evicts k3, the oldest remaining key)
      expect(store.consume('k1', 3, 0.01).remaining).toBe(2);

      // k2 is still tracked (exhausted), whereas k3 was evicted and restarts at full capacity
      expect(store.consume('k2', 3, 0.01).allowed).toBe(false);
      expect(store.consume('k3', 3, 0.01).remaining).toBe(2);
    });
  });

  describe('TokenBucketLimiter', () => {
    it('validates constructor options', () => {
      expect(() => new TokenBucketLimiter({ capacity: 0, refillPerSec: 1 })).toThrow(
        'capacity must be >= 1'
      );
      expect(() => new TokenBucketLimiter({ capacity: Number.NaN, refillPerSec: 1 })).toThrow(
        'capacity must be >= 1'
      );
      expect(() => new TokenBucketLimiter({ capacity: 5, refillPerSec: 0 })).toThrow(
        'refillPerSec must be > 0'
      );
      expect(() => new TokenBucketLimiter({ capacity: 5, refillPerSec: Number.POSITIVE_INFINITY })).toThrow(
        'refillPerSec must be > 0'
      );
    });

    it('uses Redis Lua script when Redis client is ready and handles allowed + throttled responses', async () => {
      const nowMs = 1_700_000_000_000;
      const evalMock = vi
        .fn()
        .mockResolvedValueOnce([1, 4, 0, 5])
        .mockResolvedValueOnce([0, 0, 3, 5]);

      vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(true);
      vi.spyOn(RedisManager, 'getClient').mockReturnValue({
        status: 'ready',
        eval: evalMock,
      } as unknown as Redis);

      const limiter = new TokenBucketLimiter({
        capacity: 5,
        refillPerSec: 2,
        nowFn: () => nowMs,
        keyPrefix: 'rl:',
      });

      const first = await limiter.consume('tenant:a');
      expect(first).toEqual({
        allowed: true,
        remaining: 4,
        retryAfterSeconds: 0,
        limit: 5,
      });
      expect(evalMock).toHaveBeenNthCalledWith(
        1,
        TOKEN_BUCKET_LUA_SCRIPT,
        1,
        'rl:tenant:a',
        '5',
        '2',
        String(nowMs)
      );

      const second = await limiter.consume('tenant:a');
      expect(second).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 3,
        limit: 5,
      });
    });

    it('falls back seamlessly to MemoryTokenBucketStore when Redis eval throws or client is not ready', async () => {
      let nowMs = 20_000;
      const evalMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('ECONNRESET'))
        .mockResolvedValueOnce([1, 2]); // malformed (< 4 items)

      vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(true);
      vi.spyOn(RedisManager, 'getClient').mockReturnValue({
        status: 'ready',
        eval: evalMock,
      } as unknown as Redis);

      const limiter = new TokenBucketLimiter({
        capacity: 2,
        refillPerSec: 1,
        nowFn: () => nowMs,
      });

      // 1st call: eval throws -> falls back to memory (consumes 1 -> remaining 1)
      expect(await limiter.consume('tenant:fallback')).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });

      // 2nd call: eval returns malformed tuple -> falls back to memory (consumes 1 -> remaining 0)
      expect(await limiter.consume('tenant:fallback')).toEqual({
        allowed: true,
        remaining: 0,
        retryAfterSeconds: 0,
        limit: 2,
      });

      // 3rd call when client is not ready -> skips eval and uses memory store (rejected)
      vi.spyOn(RedisManager, 'getClient').mockReturnValue({
        status: 'reconnecting',
        eval: evalMock,
      } as unknown as Redis);

      expect(await limiter.consume('tenant:fallback')).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 1,
        limit: 2,
      });
      expect(evalMock).toHaveBeenCalledTimes(2);

      // Clear memory restores capacity
      nowMs += 100;
      limiter.clearMemory();
      expect(await limiter.consume('tenant:fallback')).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSeconds: 0,
        limit: 2,
      });
    });
  });
});
