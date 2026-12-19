import { z } from 'zod';
import { ULID_REGEX } from '#shared/utils/ulid.js';

export const MESSAGE_STATUSES = ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const CreateMessageBodySchema = z.object({
  tenantId: z
    .string()
    .trim()
    .min(1, 'tenantId is required')
    .max(128, 'tenantId must not exceed 128 characters')
    .regex(/^[a-zA-Z0-9._-]+$/, 'tenantId contains invalid characters'),
  conversationId: z
    .string()
    .trim()
    .min(1, 'conversationId is required')
    .max(128, 'conversationId must not exceed 128 characters'),
  to: z
    .string()
    .trim()
    .regex(/^\+[1-9]\d{6,14}$/, 'to must be a valid E.164 phone number (e.g. +919876543210)'),
  text: z
    .string()
    .trim()
    .min(1, 'text is required')
    .max(4096, 'text must not exceed 4096 characters'),
});

export const MessageIdParamSchema = z.object({
  messageId: z.string().trim().regex(ULID_REGEX, 'Invalid messageId format'),
});

export const ConversationParamsSchema = z.object({
  conversationId: z
    .string()
    .trim()
    .min(1, 'conversationId is required')
    .max(128, 'conversationId must not exceed 128 characters'),
});

export const ConversationMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().trim().min(1).optional(),
});

export type CreateMessageDto = z.infer<typeof CreateMessageBodySchema>;
export type MessageIdParamDto = z.infer<typeof MessageIdParamSchema>;
export type ConversationParamsDto = z.infer<typeof ConversationParamsSchema>;
export type ConversationMessagesQueryDto = z.infer<typeof ConversationMessagesQuerySchema>;

export interface MessageRecord {
  id: string;
  tenant_id: string;
  conversation_id: string;
  to_number: string;
  body: string;
  status: MessageStatus;
  created_at: Date;
  sent_at: Date | null;
  delivered_at: Date | null;
  read_at: Date | null;
  failed_at: Date | null;
  updated_at: Date;
  version: number;
}

export interface MessageDto {
  id: string;
  tenantId: string;
  conversationId: string;
  to: string;
  text: string;
  status: MessageStatus;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  updatedAt: string;
  version: number;
}
