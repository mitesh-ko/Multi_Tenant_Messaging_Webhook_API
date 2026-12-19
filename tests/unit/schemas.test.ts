import { describe, it, expect } from 'vitest';
import {
  ConversationMessagesQuerySchema,
  ConversationParamsSchema,
  CreateMessageBodySchema,
  MessageIdParamSchema,
} from '#modules/messages/messages.schema.js';
import { ProviderWebhookBodySchema } from '#modules/webhooks/webhooks.schema.js';
import { generateUlid } from '#shared/utils/ulid.js';

describe('Zod Request Validation Schemas (Unit Tests)', () => {
  describe('CreateMessageBodySchema', () => {
    const validBase = {
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      to: '+919876543210',
      text: 'Your Order has shipped',
    };

    it('accepts exact PDF example payload and boundary lengths (128 / 4096)', () => {
      expect(CreateMessageBodySchema.parse(validBase)).toEqual(validBase);

      const maxBoundary = {
        tenantId: 'a'.repeat(128),
        conversationId: 'c'.repeat(128),
        to: '+123456789012345', // 15 digits E.164 max
        text: 'x'.repeat(4096),
      };
      expect(CreateMessageBodySchema.parse(maxBoundary)).toEqual(maxBoundary);

      const minPhone = {
        ...validBase,
        to: '+1234567', // 7 digits E.164 min
      };
      expect(CreateMessageBodySchema.parse(minPhone)).toEqual(minPhone);
    });

    it('rejects missing fields, empty/whitespace text, and over-length fields', () => {
      expect(CreateMessageBodySchema.safeParse({}).success).toBe(false);
      expect(CreateMessageBodySchema.safeParse({ ...validBase, text: '' }).success).toBe(false);
      expect(CreateMessageBodySchema.safeParse({ ...validBase, text: '   ' }).success).toBe(false);
      expect(CreateMessageBodySchema.safeParse({ ...validBase, text: 'a'.repeat(4097) }).success).toBe(
        false
      );
      expect(
        CreateMessageBodySchema.safeParse({ ...validBase, tenantId: 'a'.repeat(129) }).success
      ).toBe(false);
      expect(
        CreateMessageBodySchema.safeParse({ ...validBase, tenantId: 'bad tenant' }).success
      ).toBe(false);
      expect(
        CreateMessageBodySchema.safeParse({ ...validBase, conversationId: '' }).success
      ).toBe(false);
      expect(
        CreateMessageBodySchema.safeParse({ ...validBase, conversationId: 'c'.repeat(129) }).success
      ).toBe(false);
    });

    it.each([
      '919876543210',
      '+019876543210',
      '+123456',
      '+1234567890123456',
      '+9198765abcd',
      '',
    ])('rejects invalid E.164 phone number: %s', (badPhone) => {
      expect(CreateMessageBodySchema.safeParse({ ...validBase, to: badPhone }).success).toBe(false);
    });
  });

  describe('ConversationMessagesQuerySchema & Param Schemas', () => {
    it('enforces limit defaults (20) and bounds (1..100)', () => {
      expect(ConversationMessagesQuerySchema.parse({})).toEqual({ limit: 20 });
      expect(ConversationMessagesQuerySchema.parse({ limit: '1' })).toEqual({ limit: 1 });
      expect(ConversationMessagesQuerySchema.parse({ limit: '100' })).toEqual({ limit: 100 });

      expect(ConversationMessagesQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
      expect(ConversationMessagesQuerySchema.safeParse({ limit: '-5' }).success).toBe(false);
      expect(ConversationMessagesQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
      expect(ConversationMessagesQuerySchema.safeParse({ limit: 'abc' }).success).toBe(false);
      expect(ConversationMessagesQuerySchema.safeParse({ limit: '2.5' }).success).toBe(false);
      expect(ConversationMessagesQuerySchema.safeParse({ cursor: '' }).success).toBe(false);
    });

    it('validates MessageIdParamSchema and ConversationParamsSchema', () => {
      expect(MessageIdParamSchema.safeParse({ messageId: generateUlid() }).success).toBe(true);
      expect(MessageIdParamSchema.safeParse({ messageId: 'msg-123' }).success).toBe(false);
      expect(
        MessageIdParamSchema.safeParse({ messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAI' }).success
      ).toBe(false);

      expect(ConversationParamsSchema.safeParse({ conversationId: 'conv-100' }).success).toBe(true);
      expect(
        ConversationParamsSchema.safeParse({ conversationId: 'c'.repeat(129) }).success
      ).toBe(false);
    });
  });

  describe('ProviderWebhookBodySchema', () => {
    const validWebhook = {
      eventId: 'evt-001',
      messageId: generateUlid(),
      status: 'DELIVERED',
      occurredAt: '2026-10-16T08:30:00.000Z',
    };

    it('accepts valid webhook statuses and ISO-8601 datetime with offset', () => {
      for (const status of ['SENT', 'DELIVERED', 'READ', 'FAILED'] as const) {
        expect(ProviderWebhookBodySchema.safeParse({ ...validWebhook, status }).success).toBe(true);
      }
      expect(
        ProviderWebhookBodySchema.safeParse({
          ...validWebhook,
          occurredAt: '2026-10-16T14:00:00.000+05:30',
        }).success
      ).toBe(true);
    });

    it('rejects QUEUED status, missing/malformed occurredAt, invalid eventId, and bad messageId', () => {
      expect(ProviderWebhookBodySchema.safeParse({}).success).toBe(false);
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, status: 'QUEUED' }).success
      ).toBe(false);
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, occurredAt: '2026-10-16T08:30:00' })
          .success
      ).toBe(false);
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, occurredAt: 'not-a-date' }).success
      ).toBe(false);
      expect(ProviderWebhookBodySchema.safeParse({ ...validWebhook, eventId: '' }).success).toBe(
        false
      );
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, eventId: 'e'.repeat(129) }).success
      ).toBe(false);
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, eventId: 'evt bad' }).success
      ).toBe(false);
      expect(
        ProviderWebhookBodySchema.safeParse({ ...validWebhook, messageId: 'msg-123' }).success
      ).toBe(false);
    });
  });
});
