import { describe, it, expect } from 'vitest';
import { computeWebhookPayloadHash } from '#shared/utils/hash.js';
import { generateUlid } from '#shared/utils/ulid.js';

describe('computeWebhookPayloadHash (Unit Tests)', () => {
  it('produces identical SHA-256 hex hashes for semantically equivalent timestamps', () => {
    const messageId = generateUlid();

    const hashA = computeWebhookPayloadHash({
      eventId: 'evt-001',
      messageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    });

    const hashB = computeWebhookPayloadHash({
      eventId: 'evt-001',
      messageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T14:00:00.000+05:30',
    });

    expect(hashA).toHaveLength(64);
    expect(hashA).toBe(hashB);
  });

  it('produces distinct hashes when any payload field changes', () => {
    const messageId = generateUlid();
    const base = {
      eventId: 'evt-001',
      messageId,
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    };

    const baseHash = computeWebhookPayloadHash(base);

    expect(computeWebhookPayloadHash({ ...base, status: 'READ' })).not.toBe(baseHash);
    expect(computeWebhookPayloadHash({ ...base, messageId: generateUlid() })).not.toBe(baseHash);
    expect(computeWebhookPayloadHash({ ...base, occurredAt: '2026-10-16T08:31:00.000Z' })).not.toBe(
      baseHash
    );
  });
});
