import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import type { Knex } from 'knex';
import { createApp } from '#src/app.js';
import { env } from '#config/env.config.js';
import { RedisManager } from '#config/redis.config.js';
import { messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord, MessageStatus } from '#modules/messages/messages.schema.js';
import { webhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import type { WebhookEventStatus, WebhookTransitionResult } from '#modules/webhooks/transitions.js';
import {
  JobDispatcher,
  JobRegistry,
  registerCoreJobHandlers,
  WEBHOOK_EVENT_JOB_NAME,
} from '#shared/jobs/index.js';

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async worker condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

describe('Provider Webhook Ingest & Worker Integration Tests', () => {
  const app = createApp();
  let messagesStore: Map<string, MessageRecord>;
  let eventsStore: Map<string, WebhookEventRecord>;

  beforeEach(() => {
    messagesStore = new Map();
    eventsStore = new Map();

    JobRegistry.clear();
    registerCoreJobHandlers();
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(false);
    vi.spyOn(env, 'WEBHOOK_BACKOFF_MS', 'get').mockReturnValue(10);
    vi.spyOn(env, 'WEBHOOK_MAX_ATTEMPTS', 'get').mockReturnValue(3);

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

    vi.spyOn(messagesRepository, 'findByIdForTenant').mockImplementation(
      async (tenantId, messageId) => {
        const msg = messagesStore.get(messageId);
        return msg && msg.tenant_id === tenantId ? msg : null;
      }
    );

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

        const tsMap: Record<WebhookEventStatus, 'sent_at' | 'delivered_at' | 'read_at' | 'failed_at'> =
          {
            SENT: 'sent_at',
            DELIVERED: 'delivered_at',
            READ: 'read_at',
            FAILED: 'failed_at',
          };
        const col = tsMap[params.eventStatus];

        if (!params.updateStatus && !params.backfillTimestamp) {
          return 0;
        }

        if (params.updateStatus) {
          if (msg.version !== params.expectedVersion) {
            return 0;
          }
          msg.status = params.nextStatus;
          msg.version += 1;
          msg.updated_at = new Date();
          if (msg[col] === null) {
            msg[col] = params.occurredAt;
          }
          return 1;
        }

        if (msg[col] === null) {
          msg[col] = params.occurredAt;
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
        evt.last_error = null;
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

  const createTestMessage = async (): Promise<string> => {
    const res = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Your Order has shipped',
      });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  it('rejects invalid payloads with 400 and unknown messageId with 404 (storing nothing)', async () => {
    const missingFields = await request(app).post('/api/v1/webhooks/provider').send({});
    expect(missingFields.status).toBe(400);
    expect(missingFields.body.errorCode).toBe('VALIDATION_ERROR');

    const badPayloads = [
      {
        eventId: 'evt-bad-ulid',
        messageId: 'not-a-ulid',
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:30:00.000Z',
      },
      {
        eventId: 'evt-bad-status',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'QUEUED',
        occurredAt: '2026-10-16T08:30:00.000Z',
      },
      {
        eventId: 'evt-bad-status-2',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'UNKNOWN_STATUS',
        occurredAt: '2026-10-16T08:30:00.000Z',
      },
      {
        eventId: 'evt-bad-date',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'DELIVERED',
        occurredAt: 'not-a-date',
      },
      {
        eventId: 'evt-missing-tz',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:30:00',
      },
      {
        eventId: 'evt bad space',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:30:00.000Z',
      },
    ];

    for (const payload of badPayloads) {
      const badRes = await request(app).post('/api/v1/webhooks/provider').send(payload);
      expect(badRes.status).toBe(400);
      expect(badRes.body.errorCode).toBe('VALIDATION_ERROR');
    }

    const unknownRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-unknown',
      messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });
    expect(unknownRes.status).toBe(404);
    expect(eventsStore.size).toBe(0);
  });

  it('handles duplicate sequential, timezone-equivalent, and concurrent Promise.all webhooks and 409 payload conflict', async () => {
    const messageId = await createTestMessage();
    const otherMessageId = await createTestMessage();

    const payload = {
      eventId: 'evt-001',
      messageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    };

    const responses = await Promise.all([
      request(app).post('/api/v1/webhooks/provider').send(payload),
      request(app).post('/api/v1/webhooks/provider').send(payload),
      request(app).post('/api/v1/webhooks/provider').send(payload),
      request(app).post('/api/v1/webhooks/provider').send(payload),
      request(app).post('/api/v1/webhooks/provider').send(payload),
    ]);

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 202]);
    expect(eventsStore.size).toBe(1);

    await waitFor(() => eventsStore.get('evt-001')?.state === 'PROCESSED');

    const msgRes = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(msgRes.status).toBe(200);
    expect(msgRes.body.data.status).toBe('DELIVERED');
    expect(msgRes.body.data.version).toBe(2);

    const sequentialDup = await request(app).post('/api/v1/webhooks/provider').send(payload);
    expect(sequentialDup.status).toBe(200);
    expect(sequentialDup.body.data.duplicate).toBe(true);

    // Semantically equivalent occurredAt in +05:30 offset matches canonical hash
    const tzEquivalentDup = await request(app).post('/api/v1/webhooks/provider').send({
      ...payload,
      occurredAt: '2026-10-16T14:00:00.000+05:30',
    });
    expect(tzEquivalentDup.status).toBe(200);
    expect(tzEquivalentDup.body.data.duplicate).toBe(true);

    for (const conflictingPayload of [
      { ...payload, status: 'READ' },
      { ...payload, occurredAt: '2026-10-16T08:31:00.000Z' },
      { ...payload, messageId: otherMessageId },
    ]) {
      const conflictRes = await request(app)
        .post('/api/v1/webhooks/provider')
        .send(conflictingPayload);
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body.errorCode).toBe('WEBHOOK_PAYLOAD_CONFLICT');
    }
  });

  it('enforces full progression QUEUED -> SENT -> DELIVERED -> READ and forward skip QUEUED -> DELIVERED', async () => {
    const fullMessageId = await createTestMessage();

    for (const step of [
      { eventId: 'evt-full-1', status: 'SENT', occurredAt: '2026-10-16T08:30:00.000Z' },
      { eventId: 'evt-full-2', status: 'DELIVERED', occurredAt: '2026-10-16T08:31:00.000Z' },
      { eventId: 'evt-full-3', status: 'READ', occurredAt: '2026-10-16T08:32:00.000Z' },
    ]) {
      const res = await request(app).post('/api/v1/webhooks/provider').send({
        ...step,
        messageId: fullMessageId,
      });
      expect(res.status).toBe(202);
      await waitFor(() => eventsStore.get(step.eventId)?.state === 'PROCESSED');
      expect(eventsStore.get(step.eventId)?.result).toBe('APPLIED');
    }

    const fullMsg = await request(app)
      .get(`/api/v1/messages/${fullMessageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(fullMsg.status).toBe(200);
    expect(fullMsg.body.data).toMatchObject({
      status: 'READ',
      sentAt: '2026-10-16T08:30:00.000Z',
      deliveredAt: '2026-10-16T08:31:00.000Z',
      readAt: '2026-10-16T08:32:00.000Z',
      failedAt: null,
      version: 4,
    });

    const skipMessageId = await createTestMessage();
    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-skip-delivered',
      messageId: skipMessageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T09:00:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-skip-delivered')?.state === 'PROCESSED');

    const skipMsg = await request(app)
      .get(`/api/v1/messages/${skipMessageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(skipMsg.body.data).toMatchObject({
      status: 'DELIVERED',
      sentAt: null,
      deliveredAt: '2026-10-16T09:00:00.000Z',
      readAt: null,
      version: 2,
    });
  });

  it('backfills NULL timestamps on out-of-order events without overwriting existing ones and enforces FAILED rules', async () => {
    const messageId = await createTestMessage();

    // 1. Out-of-order READ arrives first
    const readRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-read',
      messageId,
      status: 'READ',
      occurredAt: '2026-10-16T08:35:00.000Z',
    });
    expect(readRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-read')?.state === 'PROCESSED');

    // 2. Late SENT arrives after READ -> status stays READ, event is IGNORED_STALE, sentAt backfilled
    const staleSentRes = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-sent-late',
      messageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:25:00.000Z',
    });
    expect(staleSentRes.status).toBe(202);
    await waitFor(() => eventsStore.get('evt-sent-late')?.state === 'PROCESSED');
    expect(eventsStore.get('evt-sent-late')?.result).toBe('IGNORED_STALE');

    // 3. Second late SENT with a different timestamp must NOT overwrite existing sentAt
    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-sent-late-2',
      messageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:29:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-sent-late-2')?.state === 'PROCESSED');

    const msgAfterStale = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(msgAfterStale.body.data.status).toBe('READ');
    expect(msgAfterStale.body.data.sentAt).toBe('2026-10-16T08:25:00.000Z');
    expect(msgAfterStale.body.data.readAt).toBe('2026-10-16T08:35:00.000Z');

    // 4. DELIVERED -> FAILED is ignored (cannot fail after delivery)
    const deliveredMsgId = await createTestMessage();
    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-deliv-1',
      messageId: deliveredMsgId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-deliv-1')?.state === 'PROCESSED');

    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-fail-after-deliv',
      messageId: deliveredMsgId,
      status: 'FAILED',
      occurredAt: '2026-10-16T08:31:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-fail-after-deliv')?.state === 'PROCESSED');
    expect(eventsStore.get('evt-fail-after-deliv')?.result).toBe('IGNORED_INVALID_TRANSITION');
    expect(messagesStore.get(deliveredMsgId)?.status).toBe('DELIVERED');
    expect(messagesStore.get(deliveredMsgId)?.failed_at).toBeNull();

    // 5. SENT -> FAILED is valid, and subsequent READ is ignored
    const failedMessageId = await createTestMessage();
    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-sent-before-fail',
      messageId: failedMessageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:39:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-sent-before-fail')?.state === 'PROCESSED');

    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-fail',
      messageId: failedMessageId,
      status: 'FAILED',
      occurredAt: '2026-10-16T08:40:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-fail')?.state === 'PROCESSED');

    await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-after-fail',
      messageId: failedMessageId,
      status: 'READ',
      occurredAt: '2026-10-16T08:45:00.000Z',
    });
    await waitFor(() => eventsStore.get('evt-after-fail')?.state === 'PROCESSED');

    expect(eventsStore.get('evt-after-fail')?.result).toBe('IGNORED_INVALID_TRANSITION');
    expect(messagesStore.get(failedMessageId)?.status).toBe('FAILED');
    expect(messagesStore.get(failedMessageId)?.sent_at?.toISOString()).toBe(
      '2026-10-16T08:39:00.000Z'
    );
    expect(messagesStore.get(failedMessageId)?.failed_at?.toISOString()).toBe(
      '2026-10-16T08:40:00.000Z'
    );
    expect(messagesStore.get(failedMessageId)?.read_at).toBeNull();
  });

  it('retries forced worker failures and marks event DEAD + moves to DLQ after max attempts', async () => {
    const messageId = await createTestMessage();

    vi.spyOn(webhooksRepository, 'findMessageForUpdate').mockRejectedValue(
      new Error('Forced transient DB outage')
    );

    const res = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-dlq',
      messageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });
    expect(res.status).toBe(202);

    await waitFor(() => eventsStore.get('evt-dlq')?.state === 'DEAD');

    const failedEvent = eventsStore.get('evt-dlq');
    expect(failedEvent?.attempts).toBe(3);
    expect(failedEvent?.last_error).toContain('Forced transient DB outage');

    const dlq = JobDispatcher.getInMemoryDeadLetterJobs();
    expect(dlq).toHaveLength(1);
    expect(dlq[0].jobName).toBe(WEBHOOK_EVENT_JOB_NAME);
    expect(dlq[0].payload).toMatchObject({
      eventId: 'evt-dlq',
      attempts: 3,
    });
  });

  it('validates optional x-webhook-secret header when configured', async () => {
    const messageId = await createTestMessage();
    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('provider-secret-123');

    const invalidBodyForbidden = await request(app).post('/api/v1/webhooks/provider').send({});
    expect(invalidBodyForbidden.status).toBe(403);
    expect(invalidBodyForbidden.body.errorCode).toBe('INVALID_WEBHOOK_SECRET');

    const forbidden = await request(app).post('/api/v1/webhooks/provider').send({
      eventId: 'evt-sec-1',
      messageId,
      status: 'SENT',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.errorCode).toBe('INVALID_WEBHOOK_SECRET');

    const allowed = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-webhook-secret', 'provider-secret-123')
      .send({
        eventId: 'evt-sec-2',
        messageId,
        status: 'SENT',
        occurredAt: '2026-10-16T08:30:00.000Z',
      });
    expect(allowed.status).toBe(202);
  });
});
