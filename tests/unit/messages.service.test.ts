import { describe, it, expect, vi } from 'vitest';
import { MessagesService, toMessageDto } from '#modules/messages/messages.service.js';
import type { MessagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord } from '#modules/messages/messages.schema.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '#errors/index.js';
import { encodeCursor } from '#shared/utils/cursor.js';
import { generateUlid, isValidUlid } from '#shared/utils/ulid.js';

const buildRecord = (overrides: Partial<MessageRecord> = {}): MessageRecord => ({
  id: generateUlid(),
  tenant_id: 'tenant-a',
  conversation_id: 'conv-100',
  to_number: '+919876543210',
  body: 'Your Order has shipped',
  status: 'QUEUED',
  created_at: new Date('2026-10-16T08:30:00.000Z'),
  sent_at: null,
  delivered_at: null,
  read_at: null,
  failed_at: null,
  updated_at: new Date('2026-10-16T08:30:00.000Z'),
  version: 1,
  ...overrides,
});

describe('MessagesService (Unit Tests)', () => {
  it('creates a QUEUED message with a generated ULID', async () => {
    const mockRepo = {
      insert: vi.fn(async (input) => buildRecord({ ...input })),
    } as unknown as MessagesRepository;

    const service = new MessagesService(mockRepo);
    const created = await service.createMessage('tenant-a', {
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      to: '+919876543210',
      text: 'Your Order has shipped',
    });

    expect(isValidUlid(created.id)).toBe(true);
    expect(created.status).toBe('QUEUED');
    expect(created.version).toBe(1);
    expect(created.tenantId).toBe('tenant-a');
    expect(mockRepo.insert).toHaveBeenCalledTimes(1);
  });

  it('throws ForbiddenError when body tenantId differs from authenticated tenant header', async () => {
    const mockRepo = {
      insert: vi.fn(),
    } as unknown as MessagesRepository;

    const service = new MessagesService(mockRepo);

    await expect(
      service.createMessage('tenant-a', {
        tenantId: 'tenant-b',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Hello',
      })
    ).rejects.toThrow(ForbiddenError);
    expect(mockRepo.insert).not.toHaveBeenCalled();
  });

  it('throws NotFoundError when message is missing or belongs to another tenant', async () => {
    const mockRepo = {
      findByIdForTenant: vi.fn().mockResolvedValue(null),
    } as unknown as MessagesRepository;

    const service = new MessagesService(mockRepo);
    await expect(service.getMessageById('tenant-b', generateUlid())).rejects.toThrow(NotFoundError);
  });

  it('computes nextCursor and hasMore from limit + 1 rows and rejects empty initial conversations', async () => {
    const row1 = buildRecord({ id: generateUlid(1760603400000) });
    const row2 = buildRecord({ id: generateUlid(1760603400001) });
    const row3 = buildRecord({ id: generateUlid(1760603400002) });

    const mockRepo = {
      listConversationMessages: vi
        .fn()
        .mockResolvedValueOnce([row1, row2, row3])
        .mockResolvedValueOnce([row3])
        .mockResolvedValueOnce([]),
    } as unknown as MessagesRepository;

    const service = new MessagesService(mockRepo);

    const page1 = await service.listConversationMessages('tenant-a', 'conv-100', { limit: 2 });
    expect(page1.messages).toHaveLength(2);
    expect(page1.pageInfo.hasMore).toBe(true);
    expect(page1.pageInfo.nextCursor).toBeTruthy();

    const page2 = await service.listConversationMessages('tenant-a', 'conv-100', {
      limit: 2,
      cursor: page1.pageInfo.nextCursor!,
    });
    expect(page2.messages).toHaveLength(1);
    expect(page2.pageInfo.hasMore).toBe(false);
    expect(page2.pageInfo.nextCursor).toBeNull();

    await expect(
      service.listConversationMessages('tenant-b', 'conv-100', { limit: 20 })
    ).rejects.toThrow(NotFoundError);

    await expect(
      service.listConversationMessages('tenant-a', 'conv-100', { limit: 20, cursor: 'bad!' })
    ).rejects.toThrow(BadRequestError);
  });

  it('returns empty page (not 404) when valid cursor is past the end and maps all timestamps', async () => {
    const sentAt = new Date('2026-10-16T08:31:00.000Z');
    const deliveredAt = new Date('2026-10-16T08:32:00.000Z');
    const readAt = new Date('2026-10-16T08:33:00.000Z');
    const failedAt = new Date('2026-10-16T08:34:00.000Z');

    const dto = toMessageDto(
      buildRecord({
        status: 'READ',
        sent_at: sentAt,
        delivered_at: deliveredAt,
        read_at: readAt,
        failed_at: failedAt,
        version: 4,
      })
    );

    expect(dto.sentAt).toBe(sentAt.toISOString());
    expect(dto.deliveredAt).toBe(deliveredAt.toISOString());
    expect(dto.readAt).toBe(readAt.toISOString());
    expect(dto.failedAt).toBe(failedAt.toISOString());
    expect(dto.version).toBe(4);

    const mockRepo = {
      listConversationMessages: vi.fn().mockResolvedValue([]),
    } as unknown as MessagesRepository;

    const service = new MessagesService(mockRepo);
    const tailCursor = encodeCursor({
      createdAt: '2026-10-16T08:30:00.000Z',
      id: generateUlid(1760603400000),
    });

    const tailPage = await service.listConversationMessages('tenant-a', 'conv-100', {
      limit: 20,
      cursor: tailCursor,
    });

    expect(tailPage.messages).toEqual([]);
    expect(tailPage.pageInfo).toEqual({ nextCursor: null, hasMore: false });
  });
});
