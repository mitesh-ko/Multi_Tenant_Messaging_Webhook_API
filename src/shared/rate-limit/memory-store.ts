import { DateUtil } from '#shared/utils/date.util.js';
import type { TokenBucketResult } from './redis-lua.js';

interface MemoryBucketState {
  tokens: number;
  lastRefillMs: number;
  expiresAtMs: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const MIN_IDLE_TTL_MS = 60_000;

export class MemoryTokenBucketStore {
  private readonly buckets = new Map<string, MemoryBucketState>();
  private readonly nowFn: () => number;
  private readonly maxEntries: number;

  constructor(
    nowFn: () => number = () => DateUtil.toTimestamp(),
    maxEntries: number = DEFAULT_MAX_ENTRIES
  ) {
    this.nowFn = nowFn;
    this.maxEntries = Math.max(1, maxEntries);
  }

  public consume(key: string, capacity: number, refillPerSec: number): TokenBucketResult {
    const nowMs = this.nowFn();
    const ttlMs = Math.max(MIN_IDLE_TTL_MS, Math.ceil((capacity / refillPerSec) * 1000 * 2));
    const existing = this.buckets.get(key);
    const isExpired = existing ? nowMs >= existing.expiresAtMs : false;

    if (existing && isExpired) {
      this.buckets.delete(key);
    }

    let tokens: number;
    if (!existing || isExpired) {
      this.pruneExpired(nowMs);
      this.evictOldestIfFull();
      tokens = capacity;
    } else {
      const elapsedSeconds = Math.max(0, (nowMs - existing.lastRefillMs) / 1000);
      tokens = Math.min(capacity, existing.tokens + elapsedSeconds * refillPerSec);
      this.buckets.delete(key);
    }

    let allowed = false;
    let retryAfterSeconds = 0;

    if (tokens >= 1) {
      tokens -= 1;
      allowed = true;
    } else {
      const deficit = 1 - tokens;
      retryAfterSeconds = Math.max(1, Math.ceil(deficit / refillPerSec));
    }

    this.buckets.set(key, {
      tokens,
      lastRefillMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });

    return {
      allowed,
      remaining: Math.max(0, Math.floor(tokens)),
      retryAfterSeconds,
      limit: capacity,
    };
  }

  private pruneExpired(nowMs: number): void {
    for (const [bucketKey, state] of this.buckets.entries()) {
      if (nowMs >= state.expiresAtMs) {
        this.buckets.delete(bucketKey);
      }
    }
  }

  private evictOldestIfFull(): void {
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }

  public clear(): void {
    this.buckets.clear();
  }
}
