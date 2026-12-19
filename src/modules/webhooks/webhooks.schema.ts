import { z } from 'zod';
import { ULID_REGEX } from '#shared/utils/ulid.js';
import type { WebhookEventStatus, WebhookTransitionResult } from './transitions.js';

export const WEBHOOK_EVENT_STATUSES = ['SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export const WEBHOOK_EVENT_STATES = ['PENDING', 'PROCESSING', 'PROCESSED', 'DEAD'] as const;

export type WebhookEventState = (typeof WEBHOOK_EVENT_STATES)[number];

export const ProviderWebhookBodySchema = z.object({
  eventId: z
    .string()
    .trim()
    .min(1, 'eventId is required')
    .max(128, 'eventId must not exceed 128 characters')
    .regex(/^[a-zA-Z0-9._:-]+$/, 'eventId contains invalid characters'),
  messageId: z.string().trim().regex(ULID_REGEX, 'Invalid messageId format'),
  status: z.enum(WEBHOOK_EVENT_STATUSES),
  occurredAt: z.string().datetime({ offset: true, message: 'occurredAt must be a valid ISO-8601 datetime' }),
});

export type ProviderWebhookDto = z.infer<typeof ProviderWebhookBodySchema>;

export interface WebhookEventRecord {
  id: string | number;
  event_id: string;
  message_id: string;
  status: WebhookEventStatus;
  occurred_at: Date;
  received_at: Date;
  payload_hash: string;
  state: WebhookEventState;
  result: WebhookTransitionResult | null;
  attempts: number;
  last_error: string | null;
  processed_at: Date | null;
}

export interface WebhookIngestResponseDto {
  eventId: string;
  messageId: string;
  status: WebhookEventStatus;
  state: WebhookEventState;
  result?: WebhookTransitionResult | null;
  duplicate: boolean;
}
