import express, { type Application } from 'express';
import { Queue } from 'bullmq';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '#src/app.js';
import { Database } from '#config/database.config.js';
import { env } from '#config/env.config.js';
import { RedisManager } from '#config/redis.config.js';
import { errorHandler } from '#middlewares/error.middleware.js';
import { createTokenBucketMiddleware } from '#middlewares/rate-limiter.middleware.js';
import type { MessageDto, MessageRecord } from '#modules/messages/messages.schema.js';
import { metricsService } from '#modules/metrics/metrics.service.js';
import { webhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import {
  JobDispatcher,
  JobWorker,
  registerCoreJobHandlers,
  sweepPendingWebhookEvents,
  WEBHOOK_EVENT_JOB_NAME,
} from '#shared/jobs/index.js';
import { TokenBucketLimiter } from '#shared/rate-limit/index.js';
import { computeWebhookPayloadHash } from '#shared/utils/hash.js';
import { generateUlid } from '#shared/utils/ulid.js';
import {
  resetDatabaseAndRedis,
  startTestEnvironment,
  stopTestEnvironment,
  waitForCondition,
  type TestEnvironment,
} from '../helpers/testcontainers.js';

const applyTestEnvOverrides = (): void => {
  vi.spyOn(env, 'WEBHOOK_BACKOFF_MS', 'get').mockReturnValue(25);
  vi.spyOn(env, 'WEBHOOK_MAX_ATTEMPTS', 'get').mockReturnValue(3);
  vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('');
};

describe('PostgreSQL 16 + Redis E2E Integration Tests', () => {
  let envHandle: TestEnvironment;
  let app: Application;

  beforeAll(async () => {
    envHandle = await startTestEnvironment();
    applyTestEnvOverrides();
    registerCoreJobHandlers();
    app = createApp();
  }, 120000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    applyTestEnvOverrides();
    metricsService.register.resetMetrics();
    await resetDatabaseAndRedis();
    await JobWorker.start();
  });

  afterEach(async () => {
    await JobWorker.stop();
    await JobDispatcher.close();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await stopTestEnvironment();
  }, 60000);

  const createMessageViaHttp = async (
    targetApp: Application,
    overrides: Partial<{
      tenantId: string;
      conversationId: string;
      to: string;
      text: string;
    }> = {}
  ): Promise<MessageDto> => {
    const tenantId = overrides.tenantId ?? 'tenant-a';
    const res = await request(targetApp)
      .post('/api/v1/messages')
      .set('x-tenant-id', tenantId)
      .send({
        tenantId,
        conversationId: overrides.conversationId ?? 'conv-e2e',
        to: overrides.to ?? '+919876543210',
        text: overrides.text ?? 'Hello from E2E test',
      });

    expect(res.status).toBe(201);
    return res.body.data as MessageDto;
  };

  const fetchEventRow = async (eventId: string): Promise<WebhookEventRecord | undefined> => {
    return Database.getKnex()<WebhookEventRecord>('webhook_events')
      .where({ event_id: eventId })
      .first();
  };

  const fetchMessageRow = async (messageId: string): Promise<MessageRecord | undefined> => {
    return Database.getKnex()<MessageRecord>('messages').where({ id: messageId }).first();
  };

  it('1. GET /health reports database & redis up and GET /metrics returns Prometheus text', async () => {
    const healthRes = await request(app).get('/health');

    expect(healthRes.status).toBe(200);
    expect(healthRes.body.success).toBe(true);
    expect(healthRes.body.data.status).toBe('healthy');
    expect(healthRes.body.data.services.database).toBe('up');
    expect(healthRes.body.data.services.redis).toBe('up');

    const metricsRes = await request(app).get('/metrics');

    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.text).toContain('http_request_duration_seconds');
    expect(metricsRes.text).toContain('webhook_events_received_total');
    expect(metricsRes.text).toContain('webhook_queue_depth');
  });

  it('2. persists created messages across database pool disconnect/reconnect and fresh app instance', async () => {
    const created = await createMessageViaHttp(app, {
      conversationId: 'conv-restart',
      text: 'Persist across restart',
    });

    await Database.disconnect();
    await Database.connect(envHandle.postgresUri);
    const restartedApp = createApp();

    const getRes = await request(restartedApp)
      .get(`/api/v1/messages/${created.id}`)
      .set('x-tenant-id', 'tenant-a');

    expect(getRes.status).toBe(200);
    expect(getRes.body.success).toBe(true);
    expect(getRes.body.data).toMatchObject({
      id: created.id,
      tenantId: 'tenant-a',
      conversationId: 'conv-restart',
      to: '+919876543210',
      text: 'Persist across restart',
      status: 'QUEUED',
      version: 1,
    });
  });

  it('3. enforces real SQL cursor pagination stability and strict tenant isolation', async () => {
    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const msg = await createMessageViaHttp(app, {
        tenantId: 'tenant-a',
        conversationId: 'conv-e2e',
        text: `Message #${i}`,
      });
      createdIds.push(msg.id);
    }

    const page1 = await request(app)
      .get('/api/v1/conversations/conv-e2e/messages?limit=2')
      .set('x-tenant-id', 'tenant-a');

    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.meta.hasMore).toBe(true);
    expect(typeof page1.body.meta.nextCursor).toBe('string');

    const page2 = await request(app)
      .get(
        `/api/v1/conversations/conv-e2e/messages?limit=2&cursor=${encodeURIComponent(
          page1.body.meta.nextCursor as string
        )}`
      )
      .set('x-tenant-id', 'tenant-a');

    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(2);
    expect(page2.body.meta.hasMore).toBe(true);
    expect(typeof page2.body.meta.nextCursor).toBe('string');

    const page3 = await request(app)
      .get(
        `/api/v1/conversations/conv-e2e/messages?limit=2&cursor=${encodeURIComponent(
          page2.body.meta.nextCursor as string
        )}`
      )
      .set('x-tenant-id', 'tenant-a');

    expect(page3.status).toBe(200);
    expect(page3.body.data).toHaveLength(1);
    expect(page3.body.meta.hasMore).toBe(false);
    expect(page3.body.meta.nextCursor).toBeNull();

    const paginatedMessages = [
      ...(page1.body.data as MessageDto[]),
      ...(page2.body.data as MessageDto[]),
      ...(page3.body.data as MessageDto[]),
    ];

    expect(paginatedMessages.map((m) => m.id)).toEqual(createdIds);
    for (let i = 1; i < paginatedMessages.length; i++) {
      const prev = paginatedMessages[i - 1];
      const curr = paginatedMessages[i];
      const isOrdered =
        prev.createdAt < curr.createdAt ||
        (prev.createdAt === curr.createdAt && prev.id < curr.id);
      expect(isOrdered).toBe(true);
    }

    // Cross-tenant isolation: tenant-b receives 404 for message and conversation reads
    const crossMessageRes = await request(app)
      .get(`/api/v1/messages/${createdIds[0]}`)
      .set('x-tenant-id', 'tenant-b');
    expect(crossMessageRes.status).toBe(404);

    const crossConvRes = await request(app)
      .get('/api/v1/conversations/conv-e2e/messages')
      .set('x-tenant-id', 'tenant-b');
    expect(crossConvRes.status).toBe(404);

    // Body/header tenant mismatch returns 403
    const mismatchRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-b')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-e2e',
        to: '+919876543210',
        text: 'Cross-tenant attempt',
      });
    expect(mismatchRes.status).toBe(403);
    expect(mismatchRes.body.errorCode).toBe('TENANT_MISMATCH');
  });

  it('4. deduplicates concurrent identical webhooks (Promise.all) and returns 409 on payload conflict', async () => {
    const message = await createMessageViaHttp(app);
    const payload = {
      eventId: 'evt-concurrent-1',
      messageId: message.id,
      status: 'SENT',
      occurredAt: '2026-12-19T12:00:00.000Z',
    };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post('/api/v1/webhooks/provider').send(payload)
      )
    );

    const accepted = responses.filter((res) => res.status === 202);
    const duplicates = responses.filter((res) => res.status === 200);

    expect(accepted).toHaveLength(1);
    expect(accepted[0].body.data.duplicate).toBe(false);
    expect(duplicates).toHaveLength(4);
    for (const dup of duplicates) {
      expect(dup.body.data.duplicate).toBe(true);
    }

    await waitForCondition(async () => {
      const evt = await fetchEventRow(payload.eventId);
      return evt?.state === 'PROCESSED';
    });

    const eventRows = await Database.getKnex()<WebhookEventRecord>('webhook_events').where({
      event_id: payload.eventId,
    });
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0].result).toBe('APPLIED');

    const updatedMsg = await fetchMessageRow(message.id);
    expect(updatedMsg?.status).toBe('SENT');
    expect(updatedMsg?.version).toBe(2);

    const conflictRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .send({
        ...payload,
        status: 'DELIVERED',
      });

    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.errorCode).toBe('WEBHOOK_PAYLOAD_CONFLICT');
  });

  it('5. returns 404 for unknown messageId and persists zero webhook rows', async () => {
    const unknownMessageId = generateUlid();

    const res = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-unknown-msg',
      messageId: unknownMessageId,
      status: 'SENT',
      occurredAt: '2026-12-19T12:00:00.000Z',
    });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);

    const countResult = await Database.getKnex()('webhook_events').count<{ count: string }[]>('* as count');
    expect(Number(countResult[0].count)).toBe(0);
  });

  it('6. handles full status progression, out-of-order READ -> SENT backfill without overwrite, and terminal FAILED', async () => {
    // Message A: QUEUED -> SENT -> DELIVERED -> READ
    const msgA = await createMessageViaHttp(app, { text: 'Message A' });

    const steps: Array<{ eventId: string; status: 'SENT' | 'DELIVERED' | 'READ'; occurredAt: string; expectedVersion: number }> = [
      { eventId: 'evt-a-sent', status: 'SENT', occurredAt: '2026-12-19T12:01:00.000Z', expectedVersion: 2 },
      { eventId: 'evt-a-delivered', status: 'DELIVERED', occurredAt: '2026-12-19T12:02:00.000Z', expectedVersion: 3 },
      { eventId: 'evt-a-read', status: 'READ', occurredAt: '2026-12-19T12:03:00.000Z', expectedVersion: 4 },
    ];

    for (const step of steps) {
      const res = await request(app).post('/api/v1/webhooks/provider').send({
        eventId: step.eventId,
        messageId: msgA.id,
        status: step.status,
        occurredAt: step.occurredAt,
      });
      expect(res.status).toBe(202);

      await waitForCondition(async () => {
        const evt = await fetchEventRow(step.eventId);
        return evt?.state === 'PROCESSED';
      });

      const currentMsgA = await fetchMessageRow(msgA.id);
      expect(currentMsgA?.status).toBe(step.status);
      expect(currentMsgA?.version).toBe(step.expectedVersion);
    }

    const finalMsgA = await fetchMessageRow(msgA.id);
    expect(finalMsgA?.sent_at?.toISOString()).toBe('2026-12-19T12:01:00.000Z');
    expect(finalMsgA?.delivered_at?.toISOString()).toBe('2026-12-19T12:02:00.000Z');
    expect(finalMsgA?.read_at?.toISOString()).toBe('2026-12-19T12:03:00.000Z');
    expect(finalMsgA?.failed_at).toBeNull();

    // Message B: READ arrives first, then late SENT backfills sent_at once, second SENT does not overwrite
    const msgB = await createMessageViaHttp(app, { text: 'Message B' });

    const readRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-b-read',
      messageId: msgB.id,
      status: 'READ',
      occurredAt: '2026-12-19T12:05:00.000Z',
    });
    expect(readRes.status).toBe(202);

    await waitForCondition(async () => (await fetchEventRow('evt-b-read'))?.state === 'PROCESSED');

    const staleSent1 = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-b-sent-1',
      messageId: msgB.id,
      status: 'SENT',
      occurredAt: '2026-12-19T12:01:00.000Z',
    });
    expect(staleSent1.status).toBe(202);

    await waitForCondition(async () => (await fetchEventRow('evt-b-sent-1'))?.state === 'PROCESSED');

    const staleEvent1 = await fetchEventRow('evt-b-sent-1');
    expect(staleEvent1?.result).toBe('IGNORED_STALE');

    const msgBAfterFirstStale = await fetchMessageRow(msgB.id);
    expect(msgBAfterFirstStale?.status).toBe('READ');
    expect(msgBAfterFirstStale?.version).toBe(2);
    expect(msgBAfterFirstStale?.sent_at?.toISOString()).toBe('2026-12-19T12:01:00.000Z');

    const staleSent2 = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-b-sent-2',
      messageId: msgB.id,
      status: 'SENT',
      occurredAt: '2026-12-19T12:02:00.000Z',
    });
    expect(staleSent2.status).toBe(202);

    await waitForCondition(async () => (await fetchEventRow('evt-b-sent-2'))?.state === 'PROCESSED');

    const staleEvent2 = await fetchEventRow('evt-b-sent-2');
    expect(staleEvent2?.result).toBe('IGNORED_STALE');

    const msgBAfterSecondStale = await fetchMessageRow(msgB.id);
    expect(msgBAfterSecondStale?.status).toBe('READ');
    expect(msgBAfterSecondStale?.version).toBe(2);
    expect(msgBAfterSecondStale?.sent_at?.toISOString()).toBe('2026-12-19T12:01:00.000Z');

    // Message C: QUEUED -> FAILED succeeds; subsequent DELIVERED is IGNORED_INVALID_TRANSITION
    const msgC = await createMessageViaHttp(app, { text: 'Message C' });

    const failRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-c-failed',
      messageId: msgC.id,
      status: 'FAILED',
      occurredAt: '2026-12-19T12:04:00.000Z',
    });
    expect(failRes.status).toBe(202);

    await waitForCondition(async () => (await fetchEventRow('evt-c-failed'))?.state === 'PROCESSED');

    const msgCAfterFail = await fetchMessageRow(msgC.id);
    expect(msgCAfterFail?.status).toBe('FAILED');
    expect(msgCAfterFail?.failed_at?.toISOString()).toBe('2026-12-19T12:04:00.000Z');
    expect(msgCAfterFail?.version).toBe(2);

    const deliveredAfterFailRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-c-delivered',
      messageId: msgC.id,
      status: 'DELIVERED',
      occurredAt: '2026-12-19T12:06:00.000Z',
    });
    expect(deliveredAfterFailRes.status).toBe(202);

    await waitForCondition(async () => (await fetchEventRow('evt-c-delivered'))?.state === 'PROCESSED');

    const invalidEvent = await fetchEventRow('evt-c-delivered');
    expect(invalidEvent?.result).toBe('IGNORED_INVALID_TRANSITION');

    const finalMsgC = await fetchMessageRow(msgC.id);
    expect(finalMsgC?.status).toBe('FAILED');
    expect(finalMsgC?.delivered_at).toBeNull();
    expect(finalMsgC?.version).toBe(2);
  });

  it('7. sweeper recovers aged PENDING webhook_events rows and dispatches them to real BullMQ worker', async () => {
    const message = await createMessageViaHttp(app, { text: 'Sweeper recovery target' });
    const eventId = 'evt-sweeper-recovery';
    const occurredAt = new Date('2026-12-19T12:10:00.000Z');
    const payloadHash = computeWebhookPayloadHash({
      eventId,
      messageId: message.id,
      status: 'DELIVERED',
      occurredAt: occurredAt.toISOString(),
    });

    await Database.getKnex()('webhook_events').insert({
      event_id: eventId,
      message_id: message.id,
      status: 'DELIVERED',
      occurred_at: occurredAt,
      received_at: new Date(Date.now() - 60_000),
      payload_hash: payloadHash,
      state: 'PENDING',
      attempts: 0,
    });

    const reEnqueued = await sweepPendingWebhookEvents(webhooksRepository, 5000);
    expect(reEnqueued).toBe(1);

    await waitForCondition(async () => {
      const evt = await fetchEventRow(eventId);
      return evt?.state === 'PROCESSED';
    });

    const processedEvent = await fetchEventRow(eventId);
    expect(processedEvent?.result).toBe('APPLIED');

    const updatedMsg = await fetchMessageRow(message.id);
    expect(updatedMsg?.status).toBe('DELIVERED');
    expect(updatedMsg?.delivered_at?.toISOString()).toBe('2026-12-19T12:10:00.000Z');
  });

  it('8. retries failing jobs via BullMQ, marks webhook_events.state DEAD, and moves job to app-tasks-dlq', async () => {
    const message = await createMessageViaHttp(app, { text: 'DLQ failure target' });
    const eventId = 'evt-dlq-exhausted';

    vi.spyOn(webhooksRepository, 'findMessageForUpdate').mockRejectedValue(
      new Error('Simulated transient DB failure')
    );

    const ingestRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId,
      messageId: message.id,
      status: 'SENT',
      occurredAt: '2026-12-19T12:15:00.000Z',
    });
    expect(ingestRes.status).toBe(202);

    await waitForCondition(async () => {
      const evt = await fetchEventRow(eventId);
      return evt?.state === 'DEAD';
    }, 10000);

    const deadEvent = await fetchEventRow(eventId);
    expect(deadEvent?.state).toBe('DEAD');
    expect(deadEvent?.attempts).toBe(3);
    expect(deadEvent?.last_error).toContain('Simulated transient DB failure');

    const dlqQueue = new Queue('app-tasks-dlq', {
      connection: RedisManager.getProducerConnectionOptions(),
    });

    try {
      const dlqJobs = await dlqQueue.getJobs(['waiting', 'active', 'delayed', 'failed', 'completed']);
      const matchingJob = dlqJobs.find((job) => {
        const data = job.data as { eventId?: string };
        return job.name === WEBHOOK_EVENT_JOB_NAME && data.eventId === eventId;
      });
      expect(matchingJob).toBeDefined();

      const metrics = await JobDispatcher.getQueueMetrics();
      expect(metrics.dlq).toBeGreaterThanOrEqual(1);
    } finally {
      await dlqQueue.close();
    }
  });

  it('9. executes real Redis Lua token bucket for burst consumption, 429 headers, and key isolation', async () => {
    // 1. Direct TokenBucketLimiter against live Redis Lua EVAL script
    const directLimiter = new TokenBucketLimiter({
      capacity: 3,
      refillPerSec: 0.1,
      keyPrefix: 'e2e:direct:',
    });

    const r1 = await directLimiter.consume('tenant-a');
    const r2 = await directLimiter.consume('tenant-a');
    const r3 = await directLimiter.consume('tenant-a');
    const r4 = await directLimiter.consume('tenant-a');
    const otherTenant = await directLimiter.consume('tenant-b');

    expect(r1).toMatchObject({ allowed: true, remaining: 2, limit: 3 });
    expect(r2).toMatchObject({ allowed: true, remaining: 1, limit: 3 });
    expect(r3).toMatchObject({ allowed: true, remaining: 0, limit: 3 });
    expect(r4.allowed).toBe(false);
    expect(r4.remaining).toBe(0);
    expect(r4.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(otherTenant).toMatchObject({ allowed: true, remaining: 2, limit: 3 });

    // 2. createTokenBucketMiddleware mounted on Express app via Supertest
    const rateLimitedApp = express();
    rateLimitedApp.get(
      '/limited',
      createTokenBucketMiddleware({
        capacity: 2,
        refillPerSec: 0.1,
        keyGenerator: (req) => `e2e-mw:${req.header('x-tenant-id') ?? 'anon'}`,
      }),
      (_req, res) => {
        res.status(200).json({ ok: true });
      }
    );
    rateLimitedApp.use(errorHandler);

    const mw1 = await request(rateLimitedApp).get('/limited').set('x-tenant-id', 'tenant-x');
    expect(mw1.status).toBe(200);
    expect(mw1.headers['x-ratelimit-limit']).toBe('2');
    expect(mw1.headers['x-ratelimit-remaining']).toBe('1');

    const mw2 = await request(rateLimitedApp).get('/limited').set('x-tenant-id', 'tenant-x');
    expect(mw2.status).toBe(200);
    expect(mw2.headers['x-ratelimit-limit']).toBe('2');
    expect(mw2.headers['x-ratelimit-remaining']).toBe('0');

    const mwThrottled = await request(rateLimitedApp).get('/limited').set('x-tenant-id', 'tenant-x');
    expect(mwThrottled.status).toBe(429);
    expect(mwThrottled.body.errorCode).toBe('RATE_LIMIT_EXCEEDED');
    expect(mwThrottled.headers['x-ratelimit-limit']).toBe('2');
    expect(mwThrottled.headers['x-ratelimit-remaining']).toBe('0');
    expect(Number(mwThrottled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    const mwIsolated = await request(rateLimitedApp).get('/limited').set('x-tenant-id', 'tenant-y');
    expect(mwIsolated.status).toBe(200);
    expect(mwIsolated.headers['x-ratelimit-remaining']).toBe('1');

    // 3. Real apiTenantRateLimiter on createApp() persists token bucket hash in live Redis
    const apiRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-lua-check')
      .send({
        tenantId: 'tenant-lua-check',
        conversationId: 'conv-lua',
        to: '+919876543210',
        text: 'Check Redis Lua key',
      });

    expect(apiRes.status).toBe(201);
    expect(apiRes.headers['x-ratelimit-limit']).toBe(String(env.API_RATE_LIMIT_CAPACITY));
    expect(apiRes.headers['x-ratelimit-remaining']).toBe(String(env.API_RATE_LIMIT_CAPACITY - 1));

    const redisClient = RedisManager.getClient();
    const bucketState = await redisClient?.hgetall('ratelimit:tenant:tenant-lua-check');
    expect(bucketState?.tokens).toBeDefined();
    expect(bucketState?.lastRefillMs).toBeDefined();
  });
});
