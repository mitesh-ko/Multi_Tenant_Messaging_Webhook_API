import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import type { Knex } from 'knex';
import { createApp } from '#src/app.js';
import { env } from '#config/env.config.js';
import { RedisManager } from '#config/redis.config.js';
import { messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord, MessageStatus } from '#modules/messages/messages.schema.js';
import { metricsService } from '#modules/metrics/metrics.service.js';
import { webhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import type { WebhookEventStatus, WebhookTransitionResult } from '#modules/webhooks/transitions.js';
import { JobDispatcher, JobRegistry, registerCoreJobHandlers } from '#shared/jobs/index.js';

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

describe('Prometheus Metrics Endpoint Integration Tests', () => {
  const app = createApp();
  let messagesStore: Map<string, MessageRecord>;
  let eventsStore: Map<string, WebhookEventRecord>;

  beforeEach(() => {
    messagesStore = new Map();
    eventsStore = new Map();
    metricsService.register.resetMetrics();

    JobRegistry.clear();
    registerCoreJobHandlers();
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(false);
    vi.spyOn(env, 'WEBHOOK_BACKOFF_MS', 'get').mockReturnValue(10);
    vi.spyOn(env, 'WEBHOOK_MAX_ATTEMPTS', 'get').mockReturnValue(2);

    vi.spyOn(messagesRepository, 'insert').mockImplementation(async (input) => {
      const now = new Date();
      const record: MessageRecord = {
        id: input.id,
        tenant_id: input.tenant_id,
        conversation_id: input.conversation_id,
        to_number: input.to_number,
        body: input.body,
        status: input.status,
        created_at: now,
        sent_at: null,
        delivered_at: null,
        read_at: null,
        failed_at: null,
        updated_at: now,
        version: input.version,
      };
      messagesStore.set(record.id, record);
      return record;
    });

    vi.spyOn(messagesRepository, 'findById').mockImplementation(async (messageId) => {
      return messagesStore.get(messageId) ?? null;
    });

    vi.spyOn(webhooksRepository, 'withTransaction').mockImplementation(async (fn) => {
      return fn({ fn: { now: () => new Date() } } as unknown as Knex.Transaction);
    });

    vi.spyOn(webhooksRepository, 'insertInboxEvent').mockImplementation(async (input) => {
      if (eventsStore.has(input.event_id)) {
        return null;
      }
      const record: WebhookEventRecord = {
        id: eventsStore.size + 1,
        event_id: input.event_id,
        message_id: input.message_id,
        status: input.status,
        occurred_at: input.occurred_at,
        received_at: new Date(),
        payload_hash: input.payload_hash,
        state: 'PENDING',
        result: null,
        attempts: 0,
        last_error: null,
        processed_at: null,
      };
      eventsStore.set(record.event_id, record);
      return record;
    });

    vi.spyOn(webhooksRepository, 'findByEventId').mockImplementation(async (eventId) => {
      return eventsStore.get(eventId) ?? null;
    });

    vi.spyOn(webhooksRepository, 'findByEventIdForUpdate').mockImplementation(async (eventId) => {
      return eventsStore.get(eventId) ?? null;
    });

    vi.spyOn(webhooksRepository, 'findMessageForUpdate').mockImplementation(async (messageId) => {
      const msg = messagesStore.get(messageId);
      return msg ? { ...msg } : null;
    });

    vi.spyOn(webhooksRepository, 'updateMessageOnTransition').mockImplementation(
      async (params: {
        messageId: string;
        expectedVersion: number;
        nextStatus: MessageStatus;
        eventStatus: WebhookEventStatus;
        occurredAt: Date;
        updateStatus: boolean;
        backfillTimestamp: boolean;
      }) => {
        const msg = messagesStore.get(params.messageId);
        if (!msg) return 0;
        if (params.updateStatus) {
          if (msg.version !== params.expectedVersion) return 0;
          msg.status = params.nextStatus;
          msg.version += 1;
          msg.sent_at = params.occurredAt;
          return 1;
        }
        return 0;
      }
    );

    vi.spyOn(webhooksRepository, 'markEventProcessed').mockImplementation(
      async (params: { eventId: string; result: WebhookTransitionResult; attempts: number }) => {
        const evt = eventsStore.get(params.eventId);
        if (!evt) return;
        evt.state = 'PROCESSED';
        evt.result = params.result;
        evt.attempts = params.attempts;
        evt.processed_at = new Date();
      }
    );

    vi.spyOn(webhooksRepository, 'recordEventFailure').mockImplementation(
      async (params: { eventId: string; errorMessage: string; isDead: boolean }) => {
        const evt = eventsStore.get(params.eventId);
        if (!evt || evt.state === 'PROCESSED') return;
        evt.state = params.isDead ? 'DEAD' : 'PENDING';
        evt.attempts += 1;
        evt.last_error = params.errorMessage;
      }
    );
  });

  afterEach(async () => {
    await JobDispatcher.close();
    JobRegistry.clear();
    vi.restoreAllMocks();
  });

  it('GET /metrics exposes Prometheus text format and tracks webhook outcomes, worker results, failures, queue depth, and HTTP durations', async () => {
    const createRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-metrics')
      .send({
        tenantId: 'tenant-metrics',
        conversationId: 'conv-metrics',
        to: '+919876543210',
        text: 'Metrics check message',
      });
    expect(createRes.status).toBe(201);
    const messageId = createRes.body.data.id as string;

    // 1. Accepted webhook -> processed by worker (APPLIED)
    const acceptedPayload = {
      eventId: 'evt-metrics-accepted',
      messageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:30:00.000Z',
    };
    const acceptedRes = await request(app).post('/api/v1/webhooks/provider').send(acceptedPayload);
    expect(acceptedRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-accepted')?.state === 'PROCESSED');

    // 2. Duplicate webhook -> 200
    const duplicateRes = await request(app).post('/api/v1/webhooks/provider').send(acceptedPayload);
    expect(duplicateRes.status).toBe(200);

    // 3. Conflicting payload -> 409
    const conflictRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .send({ ...acceptedPayload, status: 'DELIVERED' });
    expect(conflictRes.status).toBe(409);

    // 4. Unknown message -> 404
    const unknownRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-metrics-unknown',
      messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      status: 'SENT',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });
    expect(unknownRes.status).toBe(404);

    // 5. Worker retry + DLQ failure -> DEAD
    vi.spyOn(webhooksRepository, 'findMessageForUpdate').mockRejectedValue(
      new Error('Transient worker DB failure')
    );
    const failRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-metrics-fail',
      messageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:31:00.000Z',
    });
    expect(failRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-fail')?.state === 'DEAD');

    // Query /metrics
    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.headers['content-type']).toContain('version=0.0.4');
    expect(metricsRes.headers['content-type']).toContain('charset=utf-8');

    const body = metricsRes.text;
    expect(body).toContain('webhook_events_received_total{outcome="accepted"} 2');
    expect(body).toContain('webhook_events_received_total{outcome="duplicate"} 1');
    expect(body).toContain('webhook_events_received_total{outcome="conflict"} 1');
    expect(body).toContain('webhook_events_received_total{outcome="unknown_message"} 1');

    expect(body).toContain('webhook_events_processed_total{result="APPLIED"} 1');
    expect(body).toContain('webhook_events_failed_total{dead="false"} 1');
    expect(body).toContain('webhook_events_failed_total{dead="true"} 1');

    expect(body).toContain('webhook_queue_depth{state="waiting"}');
    expect(body).toContain('webhook_queue_depth{state="active"}');
    expect(body).toContain('webhook_queue_depth{state="delayed"}');
    expect(body).toContain('webhook_queue_depth{state="failed"}');
    expect(body).toContain('webhook_queue_depth{state="dlq"} 1');

    expect(body).toContain('webhook_processing_duration_seconds_count{result="APPLIED"} 1');
    expect(body).toContain(
      'http_request_duration_seconds_count{method="POST",route="/api/v1/webhooks/provider",status_code="202"} 2'
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="POST",route="/api/v1/webhooks/provider",status_code="200"} 1'
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="POST",route="/api/v1/webhooks/provider",status_code="409"} 1'
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="POST",route="/api/v1/webhooks/provider",status_code="404"} 1'
    );
  });

  it('tracks invalid_secret, IGNORED_STALE, IGNORED_INVALID_TRANSITION metrics and bounded /api-docs route labels', async () => {
    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('expected-webhook-secret');

    // 1. Invalid webhook secret -> 403 and invalid_secret outcome
    const invalidSecretRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'wrong-secret')
      .send({
        eventId: 'evt-invalid-secret',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'SENT',
        occurredAt: '2026-10-16T08:30:00.000Z',
      });
    expect(invalidSecretRes.status).toBe(403);

    // 2. IGNORED_STALE transition (READ -> SENT)
    const staleMsgRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-metrics')
      .send({
        tenantId: 'tenant-metrics',
        conversationId: 'conv-stale',
        to: '+919876543210',
        text: 'Stale transition test message',
      });
    expect(staleMsgRes.status).toBe(201);
    const staleMsgId = staleMsgRes.body.data.id as string;

    const readRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'expected-webhook-secret')
      .send({
        eventId: 'evt-metrics-read',
        messageId: staleMsgId,
        status: 'READ',
        occurredAt: '2026-10-16T08:31:00.000Z',
      });
    expect(readRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-read')?.state === 'PROCESSED');

    const staleSentRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'expected-webhook-secret')
      .send({
        eventId: 'evt-metrics-stale-sent',
        messageId: staleMsgId,
        status: 'SENT',
        occurredAt: '2026-10-16T08:30:00.000Z',
      });
    expect(staleSentRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-stale-sent')?.state === 'PROCESSED');
    expect(messagesStore.get(staleMsgId)?.status).toBe('READ');

    // 3. IGNORED_INVALID_TRANSITION (FAILED -> DELIVERED)
    const failedMsgRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-metrics')
      .send({
        tenantId: 'tenant-metrics',
        conversationId: 'conv-invalid',
        to: '+919876543210',
        text: 'Invalid transition test message',
      });
    expect(failedMsgRes.status).toBe(201);
    const failedMsgId = failedMsgRes.body.data.id as string;

    const failedRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'expected-webhook-secret')
      .send({
        eventId: 'evt-metrics-failed',
        messageId: failedMsgId,
        status: 'FAILED',
        occurredAt: '2026-10-16T08:32:00.000Z',
      });
    expect(failedRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-failed')?.state === 'PROCESSED');

    const invalidDeliveredRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'expected-webhook-secret')
      .send({
        eventId: 'evt-metrics-invalid-delivered',
        messageId: failedMsgId,
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:33:00.000Z',
      });
    expect(invalidDeliveredRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-metrics-invalid-delivered')?.state === 'PROCESSED');
    expect(messagesStore.get(failedMsgId)?.status).toBe('FAILED');

    // 4. Bounded route label for /api-docs wildcard subpaths
    const docsRes = await request(app).get('/api-docs/some-random-subpath');
    expect(docsRes.status).toBe(200);

    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);

    const body = metricsRes.text;
    expect(body).toContain('webhook_events_received_total{outcome="invalid_secret"} 1');
    expect(body).toContain('webhook_events_processed_total{result="APPLIED"} 2');
    expect(body).toContain('webhook_events_processed_total{result="IGNORED_STALE"} 1');
    expect(body).toContain('webhook_events_processed_total{result="IGNORED_INVALID_TRANSITION"} 1');
    expect(body).toContain('webhook_processing_duration_seconds_count{result="IGNORED_STALE"} 1');
    expect(body).toContain(
      'webhook_processing_duration_seconds_count{result="IGNORED_INVALID_TRANSITION"} 1'
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="POST",route="/api/v1/webhooks/provider",status_code="403"} 1'
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="GET",route="/api-docs",status_code="200"} 1'
    );
    expect(body).not.toContain('route="/api-docs/some-random-subpath"');
  });
});
