import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import type { Knex } from 'knex';
import { createApp } from '#src/app.js';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';
import { RedisManager } from '#config/redis.config.js';
import { messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord } from '#modules/messages/messages.schema.js';
import { webhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import { JobDispatcher, JobRegistry, registerCoreJobHandlers } from '#shared/jobs/index.js';

interface PinoInternalStream {
  write: (chunk: string) => void;
}

const getPinoStream = (): PinoInternalStream => {
  return (logger as unknown as Record<symbol, PinoInternalStream>)[pino.symbols.streamSym];
};

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async webhook processing');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

describe('HTTP & Webhook Log Safety Integration Tests', () => {
  const app = createApp();
  const originalLevel = logger.level;
  let capturedLogs: string[];
  let messagesStore: Map<string, MessageRecord>;
  let eventsStore: Map<string, WebhookEventRecord>;

  beforeEach(() => {
    capturedLogs = [];
    messagesStore = new Map();
    eventsStore = new Map();
    logger.level = 'info';

    vi.spyOn(getPinoStream(), 'write').mockImplementation((chunk: string) => {
      capturedLogs.push(chunk);
    });

    JobRegistry.clear();
    registerCoreJobHandlers();
    vi.spyOn(RedisManager, 'isRedisEnabled').mockReturnValue(false);
    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('super-secret-webhook-token-123');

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
      if (eventsStore.has(input.event_id)) return null;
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

    vi.spyOn(webhooksRepository, 'findByEventIdForUpdate').mockImplementation(async (eventId) => {
      return eventsStore.get(eventId) ?? null;
    });

    vi.spyOn(webhooksRepository, 'findMessageForUpdate').mockImplementation(async (messageId) => {
      const msg = messagesStore.get(messageId);
      return msg ? { ...msg } : null;
    });

    vi.spyOn(webhooksRepository, 'updateMessageOnTransition').mockImplementation(async (params) => {
      const msg = messagesStore.get(params.messageId);
      if (!msg) return 0;
      if (params.updateStatus) {
        msg.status = params.nextStatus;
        msg.version += 1;
        msg.delivered_at = params.occurredAt;
        return 1;
      }
      return 0;
    });

    vi.spyOn(webhooksRepository, 'markEventProcessed').mockImplementation(async (params) => {
      const evt = eventsStore.get(params.eventId);
      if (!evt) return;
      evt.state = 'PROCESSED';
      evt.result = params.result;
      evt.attempts = params.attempts;
      evt.processed_at = new Date();
    });
  });

  afterEach(async () => {
    logger.level = originalLevel;
    await JobDispatcher.close();
    JobRegistry.clear();
    vi.restoreAllMocks();
  });

  it('redacts authorization, x-webhook-secret, and never leaks message text or unmasked phone numbers in HTTP or worker logs', async () => {
    const secretText = 'Confidential OTP is 847291';
    const rawPhone = '+919876543210';
    const authHeader = 'Bearer secret-jwt-token-456';
    const webhookSecret = 'super-secret-webhook-token-123';

    const createRes = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .set('authorization', authHeader)
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: rawPhone,
        text: secretText,
      });
    expect(createRes.status).toBe(201);
    const messageId = createRes.body.data.id as string;

    const correlationId = 'req-corr-trace-001';
    const webhookRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-request-id', correlationId)
      .set('x-webhook-secret', webhookSecret)
      .set('authorization', authHeader)
      .send({
        eventId: 'evt-log-safe-1',
        messageId,
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:30:00.000Z',
      });
    expect(webhookRes.status).toBe(202);
    expect(webhookRes.headers['x-request-id']).toBe(correlationId);

    await waitFor(() => eventsStore.get('evt-log-safe-1')?.state === 'PROCESSED');

    const getRes = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-a')
      .set('authorization', authHeader);
    expect(getRes.status).toBe(200);

    expect(capturedLogs.length).toBeGreaterThanOrEqual(4);
    const allLogsJoined = capturedLogs.join('\n');

    expect(allLogsJoined).not.toContain(secretText);
    expect(allLogsJoined).not.toContain(rawPhone);
    expect(allLogsJoined).not.toContain(authHeader);
    expect(allLogsJoined).not.toContain(webhookSecret);

    expect(allLogsJoined).toContain('"[REDACTED]"');
    expect(allLogsJoined).toContain('Processed provider webhook event');
    const workerLogLine = capturedLogs.find((line) =>
      line.includes('Processed provider webhook event')
    );
    expect(workerLogLine).toBeDefined();
    expect(JSON.parse(workerLogLine!)).toMatchObject({
      correlationId,
      eventId: 'evt-log-safe-1',
    });
  });
});
