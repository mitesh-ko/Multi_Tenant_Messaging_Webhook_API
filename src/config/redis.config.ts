import { Redis } from 'ioredis';
import { env } from './env.config.js';
import { logger } from './logger.config.js';

export interface RedisOverrideConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  password?: string;
  db?: number;
}

interface ResolvedRedisConfig {
  enabled: boolean;
  host: string;
  port: number;
  password: string | undefined;
  db: number;
}

export class RedisManager {
  private static client: Redis | null = null;
  private static isConnected = false;
  private static overrideConfig: RedisOverrideConfig | null = null;

  private static getResolvedConfig(): ResolvedRedisConfig {
    const rawPassword =
      this.overrideConfig?.password !== undefined
        ? this.overrideConfig.password
        : env.REDIS_PASSWORD;

    return {
      enabled: this.overrideConfig?.enabled ?? env.REDIS_ENABLED,
      host: this.overrideConfig?.host ?? env.REDIS_HOST,
      port: this.overrideConfig?.port ?? env.REDIS_PORT,
      password: rawPassword || undefined,
      db: this.overrideConfig?.db ?? env.REDIS_DB,
    };
  }

  private static resetClientSync(): void {
    if (!this.client) {
      this.isConnected = false;
      return;
    }

    const existingClient = this.client;
    this.client = null;
    this.isConnected = false;

    try {
      existingClient.disconnect();
    } catch {
      // Ignore errors when forcefully closing an existing client during reconfiguration
    }
  }

  /**
   * Apply a runtime Redis configuration override (e.g. dynamic Testcontainers ports)
   * and disconnect any existing client so subsequent connections use the new settings.
   */
  public static configure(override: RedisOverrideConfig): void {
    this.resetClientSync();
    this.overrideConfig = { ...override };
  }

  /**
   * Clear any runtime Redis configuration override and revert to environment defaults.
   */
  public static resetConfig(): void {
    this.resetClientSync();
    this.overrideConfig = null;
  }

  public static getClient(): Redis | null {
    if (!this.isRedisEnabled()) {
      return null;
    }

    if (!this.client) {
      const config = this.getResolvedConfig();
      try {
        const client = new Redis({
          host: config.host,
          port: config.port,
          password: config.password,
          db: config.db,
          lazyConnect: true,
          retryStrategy(times: number) {
            const delay = Math.min(times * 200, 3000);
            return delay;
          },
          maxRetriesPerRequest: 3,
        });

        client.on('connect', () => {
          logger.info('Redis connected successfully');
          if (RedisManager.client === client) {
            RedisManager.isConnected = true;
          }
        });

        client.on('ready', () => {
          if (RedisManager.client === client) {
            RedisManager.isConnected = true;
          }
        });

        client.on('error', (err: Error) => {
          logger.warn({ err: err.message }, 'Redis connection warning/error');
          if (RedisManager.client === client) {
            RedisManager.isConnected = false;
          }
        });

        client.on('close', () => {
          if (RedisManager.client === client) {
            RedisManager.isConnected = false;
          }
        });

        this.client = client;
      } catch (err) {
        logger.error({ err }, 'Failed to initialize Redis client');
        this.client = null;
      }
    }

    return this.client;
  }

  public static async connect(override?: RedisOverrideConfig): Promise<void> {
    if (override !== undefined) {
      await this.disconnect();
      this.configure(override);
    }

    if (!this.isRedisEnabled()) {
      logger.info('Redis is disabled by configuration');
      return;
    }

    const client = this.getClient();
    if (client) {
      if (
        client.status === 'ready' ||
        client.status === 'connect' ||
        client.status === 'connecting'
      ) {
        return;
      }

      try {
        await client.connect();
      } catch (error) {
        logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Redis connect failed, continuing in fallback mode'
        );
      }
    }
  }

  public static async disconnect(): Promise<void> {
    if (!this.client) {
      this.isConnected = false;
      return;
    }

    const client = this.client;
    const wasConnected = this.isConnected || client.status === 'ready';
    this.client = null;
    this.isConnected = false;

    if (wasConnected) {
      try {
        await client.quit();
        logger.info('Redis client disconnected gracefully');
      } catch (error) {
        client.disconnect();
        logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          'Error while disconnecting Redis client'
        );
      }
    } else {
      client.disconnect();
    }
  }

  public static isRedisEnabled(): boolean {
    return this.getResolvedConfig().enabled;
  }

  public static async isHealthy(): Promise<boolean> {
    if (!this.isRedisEnabled()) return true; // consider healthy if disabled intentionally
    if (!this.client) return false;
    if (!this.isConnected && this.client.status !== 'ready') return false;

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const pong = await Promise.race([
        this.client.ping(),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Redis ping timed out')), 1000);
        }),
      ]);
      return pong === 'PONG';
    } catch {
      return false;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  public static getWorkerConnectionOptions() {
    const config = this.getResolvedConfig();
    return {
      host: config.host,
      port: config.port,
      password: config.password,
      db: config.db,
      maxRetriesPerRequest: null,
    };
  }

  public static getProducerConnectionOptions() {
    const config = this.getResolvedConfig();
    return {
      host: config.host,
      port: config.port,
      password: config.password,
      db: config.db,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    };
  }

  public static getConnectionOptions() {
    return this.getWorkerConnectionOptions();
  }
}


