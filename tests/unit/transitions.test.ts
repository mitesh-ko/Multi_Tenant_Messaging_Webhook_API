import { describe, it, expect } from 'vitest';
import {
  evaluateTransition,
  type WebhookEventStatus,
} from '#modules/webhooks/transitions.js';
import type { MessageStatus } from '#modules/messages/messages.schema.js';

describe('evaluateTransition State Machine (Exhaustive Unit Tests)', () => {
  it.each<[MessageStatus, WebhookEventStatus, MessageStatus]>([
    ['QUEUED', 'SENT', 'SENT'],
    ['QUEUED', 'DELIVERED', 'DELIVERED'],
    ['QUEUED', 'READ', 'READ'],
    ['SENT', 'DELIVERED', 'DELIVERED'],
    ['SENT', 'READ', 'READ'],
    ['DELIVERED', 'READ', 'READ'],
    ['QUEUED', 'FAILED', 'FAILED'],
    ['SENT', 'FAILED', 'FAILED'],
  ])('applies valid transition %s -> %s', (current, incoming, expectedNext) => {
    const decision = evaluateTransition(current, incoming);
    expect(decision.result).toBe('APPLIED');
    expect(decision.nextStatus).toBe(expectedNext);
    expect(decision.shouldUpdateMessageStatus).toBe(true);
    expect(decision.shouldBackfillTimestamp).toBe(true);
  });

  it.each<[MessageStatus, WebhookEventStatus]>([
    ['SENT', 'SENT'],
    ['DELIVERED', 'SENT'],
    ['DELIVERED', 'DELIVERED'],
    ['READ', 'SENT'],
    ['READ', 'DELIVERED'],
    ['READ', 'READ'],
  ])('marks %s receiving %s as IGNORED_STALE while keeping backfill enabled', (current, incoming) => {
    const decision = evaluateTransition(current, incoming);
    expect(decision.result).toBe('IGNORED_STALE');
    expect(decision.nextStatus).toBe(current);
    expect(decision.shouldUpdateMessageStatus).toBe(false);
    expect(decision.shouldBackfillTimestamp).toBe(true);
  });

  it('handles FAILED terminal rules and duplicate FAILED', () => {
    const dupFailed = evaluateTransition('FAILED', 'FAILED');
    expect(dupFailed).toEqual({
      result: 'IGNORED_STALE',
      nextStatus: 'FAILED',
      shouldUpdateMessageStatus: false,
      shouldBackfillTimestamp: false,
    });

    for (const incoming of ['SENT', 'DELIVERED', 'READ'] as const) {
      const afterFailed = evaluateTransition('FAILED', incoming);
      expect(afterFailed).toEqual({
        result: 'IGNORED_INVALID_TRANSITION',
        nextStatus: 'FAILED',
        shouldUpdateMessageStatus: false,
        shouldBackfillTimestamp: false,
      });
    }

    for (const current of ['DELIVERED', 'READ'] as const) {
      const failedAfterDelivery = evaluateTransition(current, 'FAILED');
      expect(failedAfterDelivery).toEqual({
        result: 'IGNORED_INVALID_TRANSITION',
        nextStatus: current,
        shouldUpdateMessageStatus: false,
        shouldBackfillTimestamp: false,
      });
    }
  });
});
