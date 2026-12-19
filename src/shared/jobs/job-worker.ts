import { Worker, Job } from 'bullmq';
import { JobRegistry } from './job-registry.js';
import { JobDispatcher } from './job-dispatcher.js';
import { WEBHOOK_SWEEPER_JOB_NAME } from './sweeper.js';
import { RedisManager } from '#config/redis.config.js';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';

export class JobWorker {
  private static defaultQueueName = 'app-tasks';
  private static worker: Worker | null = null;

  public static async start(): Promise<void> {
    if (!RedisManager.isRedisEnabled()) {
      logger.info('Redis is disabled: Background jobs running in asynchronous in-memory mode');
      return;
    }

    if (this.worker) {
      return;
    }

    let worker: Worker | null = null;

    try {
      const connection = RedisManager.getWorkerConnectionOptions();

      worker = new Worker(
        this.defaultQueueName,
        async (job: Job) => {
          const handler = JobRegistry.getHandler(job.name);
          if (!handler) {
            throw new Error(`No registered handler found for job '${job.name}'`);
          }

          return handler.handle(job.data, {
            id: job.id!,
            name: job.name,
            attemptsMade: job.attemptsMade,
            maxAttempts: job.opts.attempts ?? env.WEBHOOK_MAX_ATTEMPTS,
            updateProgress: async (percentage: number) => {
              await job.updateProgress(percentage);
            },
          });
        },
        {
          connection,
          concurrency: 5,
        }
      );

      worker.on('completed', (job: Job) => {
        logger.info(
          { jobId: job.id, jobName: job.name, attempts: job.attemptsMade },
          '[BullMQ Worker] Job completed successfully'
        );
      });

      worker.on('failed', (job: Job | undefined, err: Error) => {
        logger.error(
          { jobId: job?.id, jobName: job?.name, error: err.message, attempts: job?.attemptsMade },
          '[BullMQ Worker] Job failed'
        );
      });

      worker.on('error', (err: Error) => {
        logger.warn({ error: err.message }, '[BullMQ Worker] Worker connection warning');
      });

      await JobDispatcher.dispatch(
        WEBHOOK_SWEEPER_JOB_NAME,
        {},
        {
          jobId: 'webhook-pending-sweeper',
          repeatEveryMs: env.WEBHOOK_SWEEPER_INTERVAL_MS,
          attempts: 1,
          removeOnComplete: 10,
          removeOnFail: 10,
        }
      );

      this.worker = worker;
      logger.info({ queue: this.defaultQueueName, concurrency: 5 }, 'BullMQ Worker started successfully');
    } catch (error) {
      if (worker) {
        await worker.close().catch(() => {});
      }
      this.worker = null;
      logger.error({ error }, 'Failed to start BullMQ worker');
    }
  }

  public static async stop(): Promise<void> {
    if (this.worker) {
      logger.info('Stopping BullMQ worker gracefully...');
      await this.worker.close();
      this.worker = null;
      logger.info('BullMQ worker stopped');
    }
  }
}
