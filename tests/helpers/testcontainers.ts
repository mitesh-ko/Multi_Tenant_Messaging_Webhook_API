import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Database } from '#config/database.config.js';
import { RedisManager } from '#config/redis.config.js';
import { runMigrations } from '#database/migrate.js';
import { JobDispatcher, JobWorker } from '#shared/jobs/index.js';

export interface TestEnvironment {
  pgContainer: StartedPostgreSqlContainer;
  redisContainer: StartedRedisContainer;
  postgresUri: string;
  redisHost: string;
  redisPort: number;
}

let activePgContainer: StartedPostgreSqlContainer | null = null;
let activeRedisContainer: StartedRedisContainer | null = null;

export const waitForCondition = async (
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  if (await fn()) {
    return;
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
};

const stopActiveContainers = async (): Promise<void> => {
  const pgToStop = activePgContainer;
  const redisToStop = activeRedisContainer;
  activePgContainer = null;
  activeRedisContainer = null;

  await Promise.allSettled([
    pgToStop ? pgToStop.stop() : Promise.resolve(),
    redisToStop ? redisToStop.stop() : Promise.resolve(),
  ]);
};

export const startTestEnvironment = async (): Promise<TestEnvironment> => {
  const [pgResult, redisResult] = await Promise.allSettled([
    new PostgreSqlContainer('postgres:16-alpine').start(),
    new RedisContainer('redis:7.2-alpine').start(),
  ]);

  if (pgResult.status === 'fulfilled') {
    activePgContainer = pgResult.value;
  }
  if (redisResult.status === 'fulfilled') {
    activeRedisContainer = redisResult.value;
  }

  if (pgResult.status !== 'fulfilled' || redisResult.status !== 'fulfilled') {
    await stopActiveContainers();
    if (pgResult.status === 'rejected') {
      throw pgResult.reason;
    }
    if (redisResult.status === 'rejected') {
      throw redisResult.reason;
    }
    throw new Error('Failed to start test containers');
  }

  const pgContainer = pgResult.value;
  const redisContainer = redisResult.value;

  const postgresUri = pgContainer.getConnectionUri();
  const redisHost = redisContainer.getHost();
  const redisPort = redisContainer.getPort();

  try {
    await Database.connect(postgresUri);
    await runMigrations();
    await RedisManager.connect({
      enabled: true,
      host: redisHost,
      port: redisPort,
    });

    await waitForCondition(() => RedisManager.isHealthy(), 5000);

    return {
      pgContainer,
      redisContainer,
      postgresUri,
      redisHost,
      redisPort,
    };
  } catch (error) {
    await stopTestEnvironment();
    throw error;
  }
};

export const resetDatabaseAndRedis = async (): Promise<void> => {
  await JobWorker.stop();
  await JobDispatcher.close();

  await Database.getKnex().raw('TRUNCATE TABLE webhook_events, messages RESTART IDENTITY CASCADE');

  const redisClient = RedisManager.getClient();
  if (redisClient) {
    await redisClient.flushdb();
  }
};

export const stopTestEnvironment = async (): Promise<void> => {
  try {
    await JobWorker.stop();
    await JobDispatcher.close();
    await Database.disconnect();
    await RedisManager.disconnect();
    RedisManager.resetConfig();
  } finally {
    await stopActiveContainers();
  }
};
