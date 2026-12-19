import { describe, it, expect, vi, afterEach } from 'vitest';
import { WebhooksService } from '#modules/webhooks/webhooks.service.js';
import type { WebhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { MessagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord } from '#modules/messages/messages.schema.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import { ConflictError, ForbiddenError, NotFoundError } from '#errors/index.js';
import { env } from '#config/env.config.js';
import { JobDispatcher } from '#shared/jobs/job-dispatcher.js';
import { computeWebhookPayloadHash } from '#shared/utils/hash.js';
import { generateUlid } from '#shared/utils/ulid.js';

const buildMessage = (id: string): MessageRecord => ({
  id,
  tenant_id: 'tenant-a',
  conversation_id: 'conv-100',
  to_number: '+919876543210',
  body: 'Hello',
  status: 'QUEUED',
  created_at: new Date('2026-10-16T08:00:00.000Z'),
  sent_at: null,
  delivered_at: null,
  read_at: null,
  failed_at: null,
  updated_at: new Date('2026-10-16T08:00:00.000Z'),
  version: 1,
});

describe('WebhooksService (Unit Tests)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unknown messageId with NotFoundError and stores nothing', async () => {
    const webhooksRepo = { insertInboxEvent: vi.fn() } as unknown as WebhooksRepository;
    const messagesRepo = {
      findById: vi.fn().mockResolvedValue(null),
    } as unknown as MessagesRepository;

    const service = new WebhooksService(webhooksRepo, messagesRepo);

    await expect(
      service.ingestProviderWebhook({
        eventId: 'evt-404',
        messageId: generateUlid(),
        status: 'DELIVERED',
        occurredAt: '2026-10-16T08:30:00.000Z',
      })
    ).rejects.toThrow(NotFoundError);

    expect(webhooksRepo.insertInboxEvent).not.toHaveBeenCalled();
  });

  it('returns 200 duplicate for identical payload and 409 Conflict for mismatched payload', async () => {
    const messageId = generateUlid();
    const dto = {
      eventId: 'evt-dup',
      messageId,
      status: 'DELIVERED' as const,
      occurredAt: '2026-10-16T08:30:00.000Z',
    };
    const matchingHash = computeWebhookPayloadHash(dto);

    const existingRow: WebhookEventRecord = {
      id: 1,
      event_id: 'evt-dup',
      message_id: messageId,
      status: 'DELIVERED',
      occurred_at: new Date(dto.occurredAt),
      received_at: new Date(),
      payload_hash: matchingHash,
      state: 'PROCESSED',
      result: 'APPLIED',
      attempts: 1,
      last_error: null,
      processed_at: new Date(),
    };

    const webhooksRepo = {
      insertInboxEvent: vi.fn().mockResolvedValue(null),
      findByEventId: vi.fn().mockResolvedValue(existingRow),
    } as unknown as WebhooksRepository;

    const messagesRepo = {
      findById: vi.fn().mockResolvedValue(buildMessage(messageId)),
    } as unknown as MessagesRepository;

    const service = new WebhooksService(webhooksRepo, messagesRepo);

    const dupOutcome = await service.ingestProviderWebhook(dto);
    expect(dupOutcome.statusCode).toBe(200);
    expect(dupOutcome.data.duplicate).toBe(true);

    await expect(
      service.ingestProviderWebhook({
        ...dto,
        status: 'READ',
      })
    ).rejects.toThrow(ConflictError);
  });

  it('still returns 202 if JobDispatcher fails because PENDING row is committed', async () => {
    const messageId = generateUlid();
    const dto = {
      eventId: 'evt-redis-down',
      messageId,
      status: 'SENT' as const,
      occurredAt: '2026-10-16T08:30:00.000Z',
    };

    const webhooksRepo = {
      insertInboxEvent: vi.fn().mockResolvedValue({
        id: 1,
        event_id: dto.eventId,
        message_id: dto.messageId,
        status: dto.status,
        occurred_at: new Date(dto.occurredAt),
        received_at: new Date(),
        payload_hash: computeWebhookPayloadHash(dto),
        state: 'PENDING',
        result: null,
        attempts: 0,
        last_error: null,
        processed_at: null,
      }),
    } as unknown as WebhooksRepository;

    const messagesRepo = {
      findById: vi.fn().mockResolvedValue(buildMessage(messageId)),
    } as unknown as MessagesRepository;

    vi.spyOn(JobDispatcher, 'dispatch').mockRejectedValue(new Error('Redis down'));

    const service = new WebhooksService(webhooksRepo, messagesRepo);
    const outcome = await service.ingestProviderWebhook(dto);

    expect(outcome.statusCode).toBe(202);
    expect(outcome.data.state).toBe('PENDING');
    expect(outcome.data.duplicate).toBe(false);
  });

  it('enforces optional x-webhook-secret when configured', async () => {
    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('super-secret-value');
    const service = new WebhooksService();

    expect(() => service.verifyWebhookSecret('wrong-secret')).toThrow(ForbiddenError);
    expect(() => service.verifyWebhookSecret(undefined)).toThrow(ForbiddenError);
    expect(() => service.verifyWebhookSecret('super-secret-value')).not.toThrow();
  });

  it('skips already PROCESSED event idempotently and moves exhausted failures to DEAD + DLQ', async () => {
    const messageId = generateUlid();
    const processedEvent: WebhookEventRecord = {
      id: 1,
      event_id: 'evt-done',
      message_id: messageId,
      status: 'SENT',
      occurred_at: new Date(),
      received_at: new Date(),
      payload_hash: 'a'.repeat(64),
      state: 'PROCESSED',
      result: 'APPLIED',
      attempts: 1,
      last_error: null,
      processed_at: new Date(),
    };

    const findMessageForUpdate = vi.fn();
    const webhooksRepo = {
      withTransaction: async (fn: (trx: unknown) => Promise<void>) => fn({}),
      findByEventIdForUpdate: vi.fn().mockResolvedValue(processedEvent),
      findMessageForUpdate,
      recordEventFailure: vi.fn(),
    } as unknown as WebhooksRepository;

    const service = new WebhooksService(webhooksRepo, {} as MessagesRepository);
    await service.processWebhookEvent('evt-done', { attempt: 1, maxAttempts: 3 });

    expect(findMessageForUpdate).not.toHaveBeenCalled();

    // Exhausted failure marks DEAD and pushes to DLQ
    const failingRepo = {
      withTransaction: async () => {
        throw new Error('Simulated DB deadlock');
      },
      recordEventFailure: vi.fn().mockResolvedValue(undefined),
    } as unknown as WebhooksRepository;

    const dlqSpy = vi.spyOn(JobDispatcher, 'sendToDeadLetterQueue').mockResolvedValue(undefined);
    const failingService = new WebhooksService(failingRepo, {} as MessagesRepository);

    await expect(
      failingService.processWebhookEvent('evt-dead', { attempt: 3, maxAttempts: 3 })
    ).rejects.toThrow('Simulated DB deadlock');

    expect(failingRepo.recordEventFailure).toHaveBeenCalledWith({
      eventId: 'evt-dead',
      errorMessage: 'Simulated DB deadlock',
      isDead: true,
    });
    expect(dlqSpy).toHaveBeenCalledWith('webhook:process-event', {
      eventId: 'evt-dead',
      error: 'Simulated DB deadlock',
      attempts: 3,
    });
  });

  it('records non-dead retry failure when attempts remain and throws ConflictError on optimistic concurrency mismatch', async () => {
    const messageId = generateUlid();
    const pendingEvent: WebhookEventRecord = {
      id: 2,
      event_id: 'evt-conflict',
      message_id: messageId,
      status: 'DELIVERED',
      occurred_at: new Date('2026-10-16T08:30:00.000Z'),
      received_at: new Date(),
      payload_hash: 'b'.repeat(64),
      state: 'PENDING',
      result: null,
      attempts: 0,
      last_error: null,
      processed_at: null,
    };

    const webhooksRepo = {
      withTransaction: async (fn: (trx: unknown) => Promise<void>) => fn({}),
      findByEventIdForUpdate: vi.fn().mockResolvedValue(pendingEvent),
      findMessageForUpdate: vi.fn().mockResolvedValue(buildMessage(messageId)),
      updateMessageOnTransition: vi.fn().mockResolvedValue(0),
      markEventProcessed: vi.fn(),
      recordEventFailure: vi.fn().mockResolvedValue(undefined),
    } as unknown as WebhooksRepository;

    const dlqSpy = vi.spyOn(JobDispatcher, 'sendToDeadLetterQueue').mockResolvedValue(undefined);
    const service = new WebhooksService(webhooksRepo, {} as MessagesRepository);

    await expect(
      service.processWebhookEvent('evt-conflict', { attempt: 1, maxAttempts: 3 })
    ).rejects.toThrow(ConflictError);

    expect(webhooksRepo.markEventProcessed).not.toHaveBeenCalled();
    expect(webhooksRepo.recordEventFailure).toHaveBeenCalledWith({
      eventId: 'evt-conflict',
      errorMessage: expect.stringContaining('Optimistic concurrency conflict'),
      isDead: false,
    });
    expect(dlqSpy).not.toHaveBeenCalled();
  });

  it('rejects missing webhook event or missing message inside worker with NotFoundError and handles length-mismatched secrets', async () => {
    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('exact-secret-123');
    const secretService = new WebhooksService();
    expect(() => secretService.verifyWebhookSecret('short')).toThrow(ForbiddenError);
    expect(() => secretService.verifyWebhookSecret('exact-secret-124')).toThrow(ForbiddenError);

    vi.spyOn(env, 'WEBHOOK_SECRET', 'get').mockReturnValue('');
    expect(() => secretService.verifyWebhookSecret(undefined)).not.toThrow();

    const missingEventRepo = {
      withTransaction: async (fn: (trx: unknown) => Promise<void>) => fn({}),
      findByEventIdForUpdate: vi.fn().mockResolvedValue(null),
      recordEventFailure: vi.fn().mockResolvedValue(undefined),
    } as unknown as WebhooksRepository;

    const service = new WebhooksService(missingEventRepo, {} as MessagesRepository);
    await expect(
      service.processWebhookEvent('evt-missing', { attempt: 1, maxAttempts: 3 })
    ).rejects.toThrow(NotFoundError);
  });
});
