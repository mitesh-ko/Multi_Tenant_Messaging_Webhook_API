import { Database } from '#config/database.config.js';
import { RedisManager } from '#config/redis.config.js';
import { logger } from '#config/logger.config.js';
import { JobDispatcher, JobWorker } from '#shared/jobs/index.js';

const startWorker = async (): Promise<void> => {
  try {
    await Database.connect();
    await RedisManager.connect();
    await JobWorker.start();

    logger.info('Background worker process started');

    let isShuttingDown = false;
    const gracefulShutdown = async (signal: string): Promise<void> => {
      if (isShuttingDown) {
        return;
      }
      isShuttingDown = true;
      logger.info({ signal }, 'Worker graceful shutdown initiated...');

      const forceShutdownTimer = setTimeout(() => {
        logger.error('Worker graceful shutdown timed out. Forcing exit.');
        process.exit(1);
      }, 10000);

      try {
        await JobWorker.stop();
        await JobDispatcher.close();
        await Database.disconnect();
        await RedisManager.disconnect();
        clearTimeout(forceShutdownTimer);
        logger.info('Worker resources cleaned up. Exiting cleanly.');
        process.exit(0);
      } catch (error) {
        logger.error({ error }, 'Error during worker teardown');
        clearTimeout(forceShutdownTimer);
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

    process.on('uncaughtException', (err: Error) => {
      logger.fatal({ err: { message: err.message, stack: err.stack } }, 'Worker Uncaught Exception!');
      process.exit(1);
    });

    process.on('unhandledRejection', (reason: unknown) => {
      logger.fatal({ reason }, 'Worker Unhandled Promise Rejection!');
      process.exit(1);
    });
  } catch (error) {
    logger.fatal({ error }, 'Failed to start worker process');
    process.exit(1);
  }
};

void startWorker();
