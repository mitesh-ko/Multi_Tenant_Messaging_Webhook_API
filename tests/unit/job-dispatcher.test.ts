import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JobDispatcher, JobRegistry, IJobHandler } from '#shared/jobs/index.js';
import { RedisManager } from '#config/redis.config.js';

const { mockGetJobCounts, mockGetJobCountByTypes, mockQueueClose } = vi.hoisted(() => ({
  mockGetJobCounts: vi.fn().mockResolvedValue({}),
  mockGetJobCountByTypes: vi.fn().mockResolvedValue(0),
  mockQueueClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('bullmq', () => ({
  Queue: vi.fn(() => ({
    getJobCounts: mockGetJobCounts,
    getJobCountByTypes: mockGetJobCountByTypes,
    close: mockQueueClose,
    on: vi.fn(),
    add: vi.fn().mockResolvedValue({ id: 'mock-job-id' }),
    upsertJobScheduler: vi.fn().mockResolvedValue({ id: 'mock-scheduler-id' }),
    getJob: vi.fn().mockResolvedValue(null),
  })),
}));

describe('JobDispatcher & Background Task System (Unit Tests)', () => {
  beforeEach(() => {
    JobRegistry.clear();
    mockGetJobCounts.mockReset().mockResolvedValue({});
    mockGetJobCountByTypes.mockReset().mockResolvedValue(0);
    mockQueueClose.mockReset().mockResolvedValue(undefined);
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(false);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await JobDispatcher.close();
    JobRegistry.clear();
    vi.restoreAllMocks();
  });

  it('should successfully dispatch a job and process it asynchronously in the background', async () => {
    let processed = false;
    let receivedPayload: { eventId: string } | null = null;

    const mockHandler: IJobHandler<{ eventId: string }> = {
      name: 'test:async-task',
      handle: async (payload, context) => {
        receivedPayload = payload;
        await context.updateProgress(50);
        processed = true;
        return { status: 'ok' };
      },
    };

    JobRegistry.register(mockHandler);

    const jobId = await JobDispatcher.dispatch('test:async-task', { eventId: 'evt-001' });

    expect(jobId).toBeDefined();
    expect(typeof jobId).toBe('string');

    // Allow event loop tick for async worker
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(processed).toBe(true);
    expect(receivedPayload).toEqual({ eventId: 'evt-001' });

    const status = await JobDispatcher.getStatus(jobId);
    expect(status).not.toBeNull();
    expect(status?.state).toBe('completed');
    expect(status?.progress).toBe(100);
    expect(status?.returnValue).toEqual({ status: 'ok' });
  });

  it('should record failure state when job handler throws an error', async () => {
    const failingHandler: IJobHandler<{ attempt: number }> = {
      name: 'test:failing-task',
      handle: async () => {
        throw new Error('Simulated database transaction failure');
      },
    };

    JobRegistry.register(failingHandler);

    const jobId = await JobDispatcher.dispatch('test:failing-task', { attempt: 1 });

    await new Promise((resolve) => setTimeout(resolve, 50));

    const status = await JobDispatcher.getStatus(jobId);
    expect(status?.state).toBe('failed');
    expect(status?.failedReason).toBe('Simulated database transaction failure');
  });

  it('should mark job as failed if no handler is registered', async () => {
    const jobId = await JobDispatcher.dispatch('unregistered:random-job', {});

    await new Promise((resolve) => setTimeout(resolve, 50));

    const status = await JobDispatcher.getStatus(jobId);
    expect(status?.state).toBe('failed');
    expect(status?.failedReason).toContain('No handler registered');
  });

  it('configures fail-fast producer Redis options and blocking worker Redis options', () => {
    const producerOptions = RedisManager.getProducerConnectionOptions();
    expect(producerOptions).toMatchObject({
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });

    const workerOptions = RedisManager.getWorkerConnectionOptions();
    expect(workerOptions).toMatchObject({
      maxRetriesPerRequest: null,
    });
    expect(workerOptions).not.toHaveProperty('enableOfflineQueue');
    expect(RedisManager.getConnectionOptions()).toEqual(workerOptions);
  });

  it('returns BullMQ queue metrics when Redis is enabled and queue queries succeed', async () => {
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(true);
    mockGetJobCounts.mockResolvedValueOnce({
      waiting: 3,
      active: 1,
      delayed: 2,
      failed: 4,
    });
    mockGetJobCountByTypes.mockResolvedValueOnce(5);

    const metrics = await JobDispatcher.getQueueMetrics();
    expect(metrics).toEqual({
      waiting: 3,
      active: 1,
      delayed: 2,
      failed: 4,
      dlq: 5,
    });
  });

  it('falls back to in-memory queue metrics when Redis is enabled and getJobCounts rejects', async () => {
    await JobDispatcher.sendToDeadLetterQueue('webhook:event', { eventId: 'evt-dlq-reject' });

    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(true);
    mockGetJobCounts.mockRejectedValueOnce(new Error('Redis connection closed'));

    const metrics = await JobDispatcher.getQueueMetrics();
    expect(metrics).toEqual({
      waiting: 0,
      active: 0,
      delayed: 0,
      failed: 0,
      dlq: 1,
    });
  });

  it('falls back to in-memory queue metrics when Redis is enabled and getJobCounts hangs beyond timeout', async () => {
    await JobDispatcher.sendToDeadLetterQueue('webhook:event', { eventId: 'evt-dlq-timeout' });

    vi.useFakeTimers();
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(true);
    mockGetJobCounts.mockImplementationOnce(() => new Promise(() => {}));

    const metricsPromise = JobDispatcher.getQueueMetrics();
    await vi.advanceTimersByTimeAsync(1_000);

    const metrics = await metricsPromise;
    expect(metrics).toEqual({
      waiting: 0,
      active: 0,
      delayed: 0,
      failed: 0,
      dlq: 1,
    });
  });
});
