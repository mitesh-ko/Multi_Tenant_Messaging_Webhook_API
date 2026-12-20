import { createHash } from 'crypto';
import { DateUtil } from '#shared/utils/date.util.js';

export interface CanonicalWebhookPayload {
  eventId: string;
  messageId: string;
  status: string;
  occurredAt: string;
}

/**
 * Computes a deterministic SHA-256 hex digest over normalized webhook fields
 * so duplicate eventIds with identical semantics match even if JSON key order differs.
 */
export const computeWebhookPayloadHash = (payload: CanonicalWebhookPayload): string => {
  const canonical = JSON.stringify({
    eventId: payload.eventId,
    messageId: payload.messageId,
    status: payload.status,
    occurredAt: DateUtil.toUTCISOString(payload.occurredAt),
  });

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
};
