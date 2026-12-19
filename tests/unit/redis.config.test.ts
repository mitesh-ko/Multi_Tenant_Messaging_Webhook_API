import { Redis } from 'ioredis';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';
import { RedisManager } from '#config/redis.config.js';

describe('RedisManager Configuration & Health (Unit Tests)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    RedisManager.resetConfig();
  });

  it('applies runtime overrides via configure() and clears them via resetConfig()', () => {
    RedisManager.configure({
      enabled: true,
      host: '127.0.0.1',
      port: 6389,
      password: 'test-secret-password',
      db: 4,
    });

    expect(RedisManager.isRedisEnabled()).toBe(true);
    expect(RedisManager.getWorkerConnectionOptions()).toEqual({
      host: '127.0.0.1',
      port: 6389,
      password: 'test-secret-password',
      db: 4,
      maxRetriesPerRequest: null,
    });

    RedisManager.resetConfig();

    expect(RedisManager.isRedisEnabled()).toBe(env.REDIS_ENABLED);
    expect(RedisManager.getWorkerConnectionOptions()).toEqual({
      host: env.REDIS_HOST,
      port: env.REDIS_PORT,
      password: env.REDIS_PASSWORD || undefined,
      db: env.REDIS_DB,
      maxRetriesPerRequest: null,
    });
  });

  it('normalizes empty string password to undefined in resolved connection options', () => {
    RedisManager.configure({
      enabled: true,
      host: 'redis.internal',
      port: 6380,
      password: '',
      db: 2,
    });

    expect(RedisManager.getWorkerConnectionOptions()).toEqual({
      host: 'redis.internal',
      port: 6380,
      password: undefined,
      db: 2,
      maxRetriesPerRequest: null,
    });
  });

  it('differentiates producer (fast-fail) and worker (blocking) connection options', () => {
    RedisManager.configure({
      enabled: true,
      host: 'redis.test.local',
      port: 6399,
      password: 'pw',
      db: 1,
    });

    const producerOpts = RedisManager.getProducerConnectionOptions();
    const workerOpts = RedisManager.getWorkerConnectionOptions();
    const defaultOpts = RedisManager.getConnectionOptions();

    expect(producerOpts).toEqual({
      host: 'redis.test.local',
      port: 6399,
      password: 'pw',
      db: 1,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });

    expect(workerOpts).toEqual({
      host: 'redis.test.local',
      port: 6399,
      password: 'pw',
      db: 1,
      maxRetriesPerRequest: null,
    });

    expect(defaultOpts).toEqual(workerOpts);
  });

  it('disconnects existing lazy client when reconfigured or reset', () => {
    RedisManager.configure({
      enabled: true,
      host: '127.0.0.1',
      port: 6379,
    });

    const firstClient = RedisManager.getClient();
    expect(firstClient).not.toBeNull();
    const disconnectSpy = vi.spyOn(firstClient!, 'disconnect').mockImplementation(() => undefined);

    RedisManager.configure({
      enabled: true,
      host: '127.0.0.1',
      port: 6380,
    });

    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    const secondClient = RedisManager.getClient();
    expect(secondClient).not.toBeNull();
    expect(secondClient).not.toBe(firstClient);

    const secondDisconnectSpy = vi.spyOn(secondClient!, 'disconnect').mockImplementation(() => undefined);
    RedisManager.resetConfig();
    expect(secondDisconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('returns null from getClient() when Redis is disabled', () => {
    RedisManager.configure({ enabled: false });
    expect(RedisManager.isRedisEnabled()).toBe(false);
    expect(RedisManager.getClient()).toBeNull();
  });

  describe('isHealthy()', () => {
    it('returns true when Redis is intentionally disabled', async () => {
      RedisManager.configure({ enabled: false });
      await expect(RedisManager.isHealthy()).resolves.toBe(true);
    });

    it('returns false when Redis is enabled but no client has been initialized', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      await expect(RedisManager.isHealthy()).resolves.toBe(false);
    });

    it('returns false when Redis client status is not ready', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient();
      expect(client).not.toBeNull();
      expect(client!.status).toBe('wait');

      await expect(RedisManager.isHealthy()).resolves.toBe(false);
    });

    it('returns true when client is ready and PING responds with PONG', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      Object.defineProperty(client, 'status', { value: 'ready', configurable: true });
      const pingSpy = vi.spyOn(client, 'ping').mockResolvedValue('PONG');

      await expect(RedisManager.isHealthy()).resolves.toBe(true);
      expect(pingSpy).toHaveBeenCalledTimes(1);
    });

    it('returns false when PING fails or returns unexpected output', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      Object.defineProperty(client, 'status', { value: 'ready', configurable: true });

      vi.spyOn(client, 'ping').mockResolvedValueOnce('NOT_PONG');
      await expect(RedisManager.isHealthy()).resolves.toBe(false);

      vi.spyOn(client, 'ping').mockRejectedValueOnce(new Error('ETIMEDOUT'));
      await expect(RedisManager.isHealthy()).resolves.toBe(false);
    });

    it('returns false when PING hangs past the 1000ms timeout', async () => {
      vi.useFakeTimers();

      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      Object.defineProperty(client, 'status', { value: 'ready', configurable: true });
      vi.spyOn(client, 'ping').mockImplementation(() => new Promise(() => undefined));

      const healthPromise = RedisManager.isHealthy();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(healthPromise).resolves.toBe(false);
    });
  });

  describe('connect()', () => {
    it('disconnects prior client, applies override, and connects new client', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const priorClient = RedisManager.getClient()!;
      Object.defineProperty(priorClient, 'status', { value: 'ready', configurable: true });
      const priorQuitSpy = vi.spyOn(priorClient, 'quit').mockResolvedValue('OK');
      const protoConnectSpy = vi.spyOn(Redis.prototype, 'connect').mockResolvedValue(undefined);

      await RedisManager.connect({
        enabled: true,
        host: '10.10.0.2',
        port: 6391,
        db: 5,
      });

      expect(priorQuitSpy).toHaveBeenCalledTimes(1);
      expect(RedisManager.getWorkerConnectionOptions()).toEqual({
        host: '10.10.0.2',
        port: 6391,
        password: env.REDIS_PASSWORD || undefined,
        db: 5,
        maxRetriesPerRequest: null,
      });
      expect(RedisManager.getClient()).not.toBe(priorClient);
      expect(protoConnectSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['ready', 'connecting'] as const)(
      'skips client.connect() when client status is %s',
      async (status) => {
        RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
        const client = RedisManager.getClient()!;
        Object.defineProperty(client, 'status', { value: status, configurable: true });
        const connectSpy = vi.spyOn(client, 'connect').mockResolvedValue(undefined);

        await RedisManager.connect();

        expect(connectSpy).not.toHaveBeenCalled();
      }
    );

    it('logs a warning and resolves when client.connect() rejects', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      const connectSpy = vi
        .spyOn(client, 'connect')
        .mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

      await expect(RedisManager.connect()).resolves.toBeUndefined();
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        { err: 'ECONNREFUSED' },
        'Redis connect failed, continuing in fallback mode'
      );
    });
  });

  describe('disconnect()', () => {
    it('calls quit() when client is connected and clears active client', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      Object.defineProperty(client, 'status', { value: 'ready', configurable: true });
      const quitSpy = vi.spyOn(client, 'quit').mockResolvedValue('OK');
      const disconnectSpy = vi.spyOn(client, 'disconnect').mockImplementation(() => undefined);

      await RedisManager.disconnect();

      expect(quitSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).not.toHaveBeenCalled();
      expect(RedisManager.getClient()).not.toBe(client);
    });

    it('falls back to disconnect() and logs error when quit() throws', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      Object.defineProperty(client, 'status', { value: 'ready', configurable: true });
      const quitSpy = vi
        .spyOn(client, 'quit')
        .mockRejectedValueOnce(new Error('Connection is closed'));
      const disconnectSpy = vi.spyOn(client, 'disconnect').mockImplementation(() => undefined);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

      await expect(RedisManager.disconnect()).resolves.toBeUndefined();

      expect(quitSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        { err: 'Connection is closed' },
        'Error while disconnecting Redis client'
      );
    });

    it('calls disconnect() directly without quit() when client is not connected', async () => {
      RedisManager.configure({ enabled: true, host: '127.0.0.1', port: 6379 });
      const client = RedisManager.getClient()!;
      expect(client.status).toBe('wait');
      const quitSpy = vi.spyOn(client, 'quit').mockResolvedValue('OK');
      const disconnectSpy = vi.spyOn(client, 'disconnect').mockImplementation(() => undefined);

      await RedisManager.disconnect();

      expect(quitSpy).not.toHaveBeenCalled();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });
  });
});
