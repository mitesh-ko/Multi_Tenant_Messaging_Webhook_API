import { RedisManager } from '#config/redis.config.js';
import { logger } from '#config/logger.config.js';
import { DateUtil } from '#shared/utils/date.util.js';
import { MemoryTokenBucketStore } from './memory-store.js';
import { consumeRedisTokenBucket, type TokenBucketResult } from './redis-lua.js';

export interface TokenBucketLimiterOptions {
  capacity: number;
  refillPerSec: number;
  nowFn?: () => number;
  keyPrefix?: string;
}

export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly nowFn: () => number;
  private readonly keyPrefix: string;
  private readonly memoryStore: MemoryTokenBucketStore;

  constructor(options: TokenBucketLimiterOptions) {
    if (options.capacity < 1 || !Number.isFinite(options.capacity)) {
      throw new Error('TokenBucketLimiter capacity must be >= 1');
    }
    if (options.refillPerSec <= 0 || !Number.isFinite(options.refillPerSec)) {
      throw new Error('TokenBucketLimiter refillPerSec must be > 0');
    }

    this.capacity = Math.floor(options.capacity);
    this.refillPerSec = options.refillPerSec;
    this.nowFn = options.nowFn ?? (() => DateUtil.toTimestamp());
    this.keyPrefix = options.keyPrefix ?? 'ratelimit:';
    this.memoryStore = new MemoryTokenBucketStore(this.nowFn);
  }

  public async consume(key: string): Promise<TokenBucketResult> {
    if (RedisManager.isRedisEnabled()) {
      const client = RedisManager.getClient();
      if (client && client.status === 'ready') {
        try {
          return await consumeRedisTokenBucket(client, {
            key: `${this.keyPrefix}${key}`,
            capacity: this.capacity,
            refillPerSec: this.refillPerSec,
            nowMs: this.nowFn(),
          });
        } catch (error) {
          logger.warn(
            { err: error instanceof Error ? error.message : String(error) },
            'Redis token bucket evaluation failed; falling back to in-memory store'
          );
        }
      }
    }

    return this.memoryStore.consume(key, this.capacity, this.refillPerSec);
  }

  public clearMemory(): void {
    this.memoryStore.clear();
  }
}
