import { describe, it, expect, vi, afterEach } from 'vitest';
import { sweepPendingWebhookEvents, WEBHOOK_EVENT_JOB_NAME } from '#shared/jobs/index.js';
import { JobDispatcher } from '#shared/jobs/job-dispatcher.js';
import type { WebhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import type { WebhookEventRecord } from '#modules/webhooks/webhooks.schema.js';
import { generateUlid } from '#shared/utils/ulid.js';

const buildPendingEvent = (eventId: string): WebhookEventRecord => ({
  id: 1,
  event_id: eventId,
  message_id: generateUlid(),
  status: 'SENT',
  occurred_at: new Date('2026-10-16T08:30:00.000Z'),
  received_at: new Date('2026-10-16T08:30:00.000Z'),
  payload_hash: 'a'.repeat(64),
  state: 'PENDING',
  result: null,
  attempts: 0,
  last_error: null,
  processed_at: null,
});

describe('Pending Webhook Sweeper (Unit Tests)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('re-enqueues stuck PENDING events and continues when individual dispatch fails', async () => {
    const mockRepo = {
      findStuckPendingEvents: vi
        .fn()
        .mockResolvedValue([buildPendingEvent('evt-1'), buildPendingEvent('evt-2')]),
    } as unknown as WebhooksRepository;

    const dispatchSpy = vi
      .spyOn(JobDispatcher, 'dispatch')
      .mockRejectedValueOnce(new Error('Redis connection lost'))
      .mockResolvedValueOnce('webhook-evt-2');

    const count = await sweepPendingWebhookEvents(mockRepo, 5000);

    expect(mockRepo.findStuckPendingEvents).toHaveBeenCalledWith(5000);
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    expect(dispatchSpy).toHaveBeenNthCalledWith(
      2,
      WEBHOOK_EVENT_JOB_NAME,
      { eventId: 'evt-2' },
      expect.objectContaining({ jobId: 'webhook-evt-2' })
    );
    expect(count).toBe(1);
  });
});
