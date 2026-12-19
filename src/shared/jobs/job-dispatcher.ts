import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { DeadLetterEntry, JobOptions, JobState, JobStatus, QueueMetrics } from './job.types.js';
import { JobRegistry } from './job-registry.js';
import { RedisManager } from '#config/redis.config.js';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';
import { DateUtil } from '#shared/utils/date.util.js';

const KNOWN_JOB_STATES = new Set<JobState>([
  'waiting',
  'active',
  'completed',
  'failed',
  'delayed',
  'unknown',
]);

const toJobState = (state: string): JobState => {
  return KNOWN_JOB_STATES.has(state as JobState) ? (state as JobState) : 'unknown';
};

export class JobDispatcher {
  private static defaultQueueName = 'app-tasks';
  private static dlqQueueName = 'app-tasks-dlq';
  private static bullQueue: Queue | null = null;
  private static dlqQueue: Queue | null = null;
  private static inMemoryJobs = new Map<string, JobStatus<unknown>>();
  private static inMemoryDlq: DeadLetterEntry[] = [];
  private static readonly MAX_IN_MEMORY_JOBS = 200;
  private static readonly REDIS_OP_TIMEOUT_MS = 1000;

  private static async withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`${label} timed out after ${ms}ms`));
          }, ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private static getQueue(): Queue | null {
    if (!RedisManager.isRedisEnabled()) {
      return null;
    }

    if (!this.bullQueue) {
      try {
        const connection = RedisManager.getProducerConnectionOptions();
        this.bullQueue = new Queue(this.defaultQueueName, {
          connection,
          defaultJobOptions: {
            attempts: env.WEBHOOK_MAX_ATTEMPTS,
            backoff: {
              type: 'exponential',
              delay: env.WEBHOOK_BACKOFF_MS,
            },
            removeOnComplete: 100,
            removeOnFail: 500,
          },
        });

        this.bullQueue.on('error', (err: Error) => {
          logger.warn({ err: err.message }, 'BullMQ queue error');
        });

        logger.info({ queue: this.defaultQueueName }, 'Initialized BullMQ Queue with Redis');
      } catch (err) {
        logger.error({ err }, 'Failed to initialize BullMQ queue, falling back to in-memory');
        this.bullQueue = null;
      }
    }

    return this.bullQueue;
  }

  private static getDlqQueue(): Queue | null {
    if (!RedisManager.isRedisEnabled()) {
      return null;
    }

    if (!this.dlqQueue) {
      try {
        const connection = RedisManager.getProducerConnectionOptions();
        this.dlqQueue = new Queue(this.dlqQueueName, {
          connection,
          defaultJobOptions: {
            removeOnComplete: false,
            removeOnFail: false,
          },
        });

        this.dlqQueue.on('error', (err: Error) => {
          logger.warn({ err: err.message }, 'BullMQ queue error');
        });
      } catch (err) {
        logger.error({ err }, 'Failed to initialize BullMQ DLQ queue');
        this.dlqQueue = null;
      }
    }

    return this.dlqQueue;
  }

  /**
   * Dispatch a task to the background queue.
   * Returns immediately with the generated Job ID.
   */
  public static async dispatch<TPayload = unknown>(
    jobName: string,
    payload: TPayload,
    options: JobOptions = {}
  ): Promise<string> {
    const queue = this.getQueue();

    // 1. Production Mode: BullMQ + Redis
    if (queue) {
      if (options.repeatEveryMs) {
        const schedulerId = options.jobId ?? jobName;
        const job = await this.withTimeout(
          queue.upsertJobScheduler(
            schedulerId,
            { every: options.repeatEveryMs },
            {
              name: jobName,
              data: payload,
              opts: {
                attempts: options.attempts ?? env.WEBHOOK_MAX_ATTEMPTS,
                backoff: options.backoff ?? { type: 'exponential', delay: env.WEBHOOK_BACKOFF_MS },
                priority: options.priority,
                removeOnComplete: options.removeOnComplete ?? 100,
                removeOnFail: options.removeOnFail ?? 500,
              },
            }
          ),
          this.REDIS_OP_TIMEOUT_MS,
          'BullMQ upsertJobScheduler'
        );

        logger.info(
          { jobId: job.id, jobName, repeatEveryMs: options.repeatEveryMs, queue: this.defaultQueueName },
          'Upserted repeatable BullMQ job scheduler'
        );

        return job.id ?? schedulerId;
      }

      const job = await this.withTimeout(
        queue.add(jobName, payload, {
          delay: options.delay,
          attempts: options.attempts ?? env.WEBHOOK_MAX_ATTEMPTS,
          backoff: options.backoff ?? { type: 'exponential', delay: env.WEBHOOK_BACKOFF_MS },
          priority: options.priority,
          jobId: options.jobId,
          removeOnComplete: options.removeOnComplete ?? 100,
          removeOnFail: options.removeOnFail ?? 500,
        }),
        this.REDIS_OP_TIMEOUT_MS,
        'BullMQ queue.add'
      );

      logger.info(
        { jobId: job.id, jobName, delay: options.delay, queue: this.defaultQueueName },
        'Dispatched job to BullMQ queue'
      );

      return job.id!;
    }

    // 2. Fallback Mode: In-Memory Asynchronous Execution (when Redis is disabled/offline)
    const jobId = options.jobId || randomUUID();
    const now = DateUtil.toTimestamp();
    const maxAttempts = options.attempts ?? 1;
    const baseBackoffDelay =
      typeof options.backoff === 'number'
        ? options.backoff
        : (options.backoff?.delay ?? 10);

    const jobRecord: JobStatus<unknown> = {
      id: jobId,
      name: jobName,
      state: options.delay ? 'delayed' : 'waiting',
      progress: 0,
      data: payload,
      attemptsMade: 0,
      createdAt: now,
    };

    this.saveInMemoryJob(jobRecord);

    logger.debug(
      { jobId, jobName, delay: options.delay },
      'Dispatched job to in-memory async background worker'
    );

    const executeAttempt = (): void => {
      setImmediate(async () => {
        const handler = JobRegistry.getHandler(jobName);
        if (!handler) {
          jobRecord.state = 'failed';
          jobRecord.failedReason = `No handler registered for job: '${jobName}'`;
          jobRecord.finishedAt = DateUtil.toTimestamp();
          logger.error({ jobId, jobName }, 'No handler registered for background job');
          return;
        }

        jobRecord.state = 'active';
        jobRecord.processedAt = DateUtil.toTimestamp();
        const currentAttemptIndex = jobRecord.attemptsMade;
        jobRecord.attemptsMade += 1;

        try {
          const result = await handler.handle(payload, {
            id: jobId,
            name: jobName,
            attemptsMade: currentAttemptIndex,
            maxAttempts,
            updateProgress: async (percent: number) => {
              jobRecord.progress = percent;
            },
          });

          jobRecord.state = 'completed';
          jobRecord.progress = 100;
          jobRecord.returnValue = result;
          jobRecord.finishedAt = DateUtil.toTimestamp();
        } catch (err: unknown) {
          const errMessage = err instanceof Error ? err.message : 'Unknown job failure';
          if (jobRecord.attemptsMade < maxAttempts) {
            jobRecord.state = 'delayed';
            const backoffMs =
              typeof options.backoff === 'object' && options.backoff.type === 'exponential'
                ? baseBackoffDelay * Math.pow(2, currentAttemptIndex)
                : baseBackoffDelay;
            setTimeout(executeAttempt, backoffMs);
            return;
          }

          jobRecord.state = 'failed';
          jobRecord.failedReason = errMessage;
          jobRecord.finishedAt = DateUtil.toTimestamp();
          logger.error({ jobId, jobName, err }, 'In-memory background job execution failed');
        }
      });
    };

    if (options.delay && options.delay > 0) {
      setTimeout(executeAttempt, options.delay);
    } else {
      executeAttempt();
    }

    return jobId;
  }

  public static async sendToDeadLetterQueue<TPayload = unknown>(
    jobName: string,
    payload: TPayload
  ): Promise<void> {
    const dlq = this.getDlqQueue();
    if (dlq) {
      await this.withTimeout(dlq.add(jobName, payload), this.REDIS_OP_TIMEOUT_MS, 'BullMQ dlq.add');
      logger.error({ jobName, payload }, 'Moved exhausted job to BullMQ dead-letter queue');
      return;
    }

    this.inMemoryDlq.push({
      jobName,
      payload,
      failedAt: DateUtil.toUTCISOString(),
    });
    logger.error({ jobName, payload }, 'Moved exhausted job to in-memory dead-letter queue');
  }

  public static getInMemoryDeadLetterJobs(): DeadLetterEntry[] {
    return [...this.inMemoryDlq];
  }

  public static async getQueueMetrics(): Promise<QueueMetrics> {
    const queue = this.getQueue();
    if (queue) {
      try {
        const counts = await this.withTimeout(
          queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
          this.REDIS_OP_TIMEOUT_MS,
          'BullMQ getJobCounts'
        );
        const dlqQueue = this.getDlqQueue();
        const dlqCount = dlqQueue
          ? await this.withTimeout(
              dlqQueue.getJobCountByTypes('waiting', 'active', 'delayed', 'failed', 'completed'),
              this.REDIS_OP_TIMEOUT_MS,
              'BullMQ dlq getJobCountByTypes'
            )
          : 0;

        return {
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
          dlq: dlqCount,
        };
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to read BullMQ queue metrics; falling back to in-memory counts'
        );
      }
    }

    let waiting = 0;
    let active = 0;
    let delayed = 0;
    let failed = 0;

    for (const job of this.inMemoryJobs.values()) {
      switch (job.state) {
        case 'waiting':
          waiting += 1;
          break;
        case 'active':
          active += 1;
          break;
        case 'delayed':
          delayed += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        default:
          break;
      }
    }

    return {
      waiting,
      active,
      delayed,
      failed,
      dlq: this.inMemoryDlq.length,
    };
  }

  /**
   * Track the current status of a background job by ID.
   */
  public static async getStatus(jobId: string): Promise<JobStatus<unknown> | null> {
    const queue = this.getQueue();

    if (queue) {
      const job = await queue.getJob(jobId);
      if (!job) return null;

      const state = await job.getState();

      return {
        id: job.id!,
        name: job.name,
        state: toJobState(state),
        progress: typeof job.progress === 'number' ? job.progress : 0,
        data: job.data,
        returnValue: job.returnvalue,
        failedReason: job.failedReason,
        attemptsMade: job.attemptsMade,
        createdAt: job.timestamp,
        processedAt: job.processedOn,
        finishedAt: job.finishedOn,
      };
    }

    return this.inMemoryJobs.get(jobId) || null;
  }

  /**
   * Graceful close of BullMQ Queue connections on shutdown
   */
  public static async close(): Promise<void> {
    if (this.bullQueue) {
      await this.bullQueue.close();
      this.bullQueue = null;
      logger.info('BullMQ queue closed gracefully');
    }
    if (this.dlqQueue) {
      await this.dlqQueue.close();
      this.dlqQueue = null;
    }
    this.inMemoryJobs.clear();
    this.inMemoryDlq = [];
  }

  private static saveInMemoryJob(job: JobStatus<unknown>): void {
    if (this.inMemoryJobs.size >= this.MAX_IN_MEMORY_JOBS) {
      const firstKey = this.inMemoryJobs.keys().next().value;
      if (firstKey) this.inMemoryJobs.delete(firstKey);
    }
    this.inMemoryJobs.set(job.id, job);
  }
}
