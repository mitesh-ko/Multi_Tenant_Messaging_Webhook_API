import type { MessageStatus } from '#modules/messages/messages.schema.js';

export type WebhookEventStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
export type WebhookTransitionResult =
  | 'APPLIED'
  | 'IGNORED_STALE'
  | 'IGNORED_INVALID_TRANSITION';

export interface TransitionDecision {
  result: WebhookTransitionResult;
  nextStatus: MessageStatus;
  shouldUpdateMessageStatus: boolean;
  shouldBackfillTimestamp: boolean;
}

const PROGRESSIVE_RANK: Record<Exclude<MessageStatus, 'FAILED'>, number> = {
  QUEUED: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
};

/**
 * Pure status-transition state machine ordered by status rank (never by occurredAt):
 * - Progressive ranks: QUEUED (0) < SENT (1) < DELIVERED (2) < READ (3)
 * - Forward skipping is allowed (e.g. QUEUED -> DELIVERED)
 * - FAILED is terminal and only valid from QUEUED or SENT
 * - Stale/backwards progressive events never regress status, but still backfill NULL timestamps once
 */
export const evaluateTransition = (
  currentStatus: MessageStatus,
  incomingStatus: WebhookEventStatus
): TransitionDecision => {
  if (currentStatus === 'FAILED') {
    if (incomingStatus === 'FAILED') {
      return {
        result: 'IGNORED_STALE',
        nextStatus: currentStatus,
        shouldUpdateMessageStatus: false,
        shouldBackfillTimestamp: false,
      };
    }

    return {
      result: 'IGNORED_INVALID_TRANSITION',
      nextStatus: currentStatus,
      shouldUpdateMessageStatus: false,
      shouldBackfillTimestamp: false,
    };
  }

  if (incomingStatus === 'FAILED') {
    if (currentStatus === 'QUEUED' || currentStatus === 'SENT') {
      return {
        result: 'APPLIED',
        nextStatus: 'FAILED',
        shouldUpdateMessageStatus: true,
        shouldBackfillTimestamp: true,
      };
    }

    return {
      result: 'IGNORED_INVALID_TRANSITION',
      nextStatus: currentStatus,
      shouldUpdateMessageStatus: false,
      shouldBackfillTimestamp: false,
    };
  }

  const currentRank = PROGRESSIVE_RANK[currentStatus];
  const incomingRank = PROGRESSIVE_RANK[incomingStatus];

  if (incomingRank > currentRank) {
    return {
      result: 'APPLIED',
      nextStatus: incomingStatus,
      shouldUpdateMessageStatus: true,
      shouldBackfillTimestamp: true,
    };
  }

  return {
    result: 'IGNORED_STALE',
    nextStatus: currentStatus,
    shouldUpdateMessageStatus: false,
    shouldBackfillTimestamp: true,
  };
};
