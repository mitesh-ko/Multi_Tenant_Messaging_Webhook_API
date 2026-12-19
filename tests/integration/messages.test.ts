import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '#src/app.js';
import { messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord } from '#modules/messages/messages.schema.js';
import type { CursorPayload } from '#shared/utils/cursor.js';
import { isValidUlid } from '#shared/utils/ulid.js';

describe('Messages API Integration Tests', () => {
  const app = createApp();
  let store: MessageRecord[] = [];
  let fixedTimestampMs: number | null = null;

  beforeEach(() => {
    store = [];
    fixedTimestampMs = null;

    vi.spyOn(messagesRepository, 'insert').mockImplementation(async (input) => {
      const now = fixedTimestampMs !== null ? new Date(fixedTimestampMs) : new Date();
      const record: MessageRecord = {
        id: input.id,
        tenant_id: input.tenant_id,
        conversation_id: input.conversation_id,
        to_number: input.to_number,
        body: input.body,
        status: input.status,
        created_at: now,
        sent_at: null,
        delivered_at: null,
        read_at: null,
        failed_at: null,
        updated_at: now,
        version: input.version,
      };
      store.push(record);
      return record;
    });

    vi.spyOn(messagesRepository, 'findByIdForTenant').mockImplementation(
      async (tenantId, messageId) => {
        return store.find((m) => m.tenant_id === tenantId && m.id === messageId) ?? null;
      }
    );

    vi.spyOn(messagesRepository, 'listConversationMessages').mockImplementation(
      async (tenantId, conversationId, limit, cursor?: CursorPayload) => {
        const sorted = store
          .filter((m) => m.tenant_id === tenantId && m.conversation_id === conversationId)
          .sort((a, b) => {
            const timeDiff = a.created_at.getTime() - b.created_at.getTime();
            return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
          })
          .filter((m) => {
            if (!cursor) return true;
            const cursorMs = Date.parse(cursor.createdAt);
            const rowMs = m.created_at.getTime();
            return rowMs > cursorMs || (rowMs === cursorMs && m.id > cursor.id);
          });

        return sorted.slice(0, limit + 1);
      }
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /api/v1/messages creates a QUEUED message with exact PDF payload and enforces tenant + validation rules', async () => {
    const missingHeader = await request(app).post('/api/v1/messages').send({
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      to: '+919876543210',
      text: 'Hello',
    });
    expect(missingHeader.status).toBe(400);
    expect(missingHeader.body.errorCode).toBe('MISSING_TENANT_ID');

    const malformedHeader = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'invalid tenant!')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Hello',
      });
    expect(malformedHeader.status).toBe(400);
    expect(malformedHeader.body.errorCode).toBe('INVALID_TENANT_ID');

    const mismatch = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({
        tenantId: 'tenant-b',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Hello',
      });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.errorCode).toBe('TENANT_MISMATCH');

    const created = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Your Order has shipped',
      });

    expect(created.status).toBe(201);
    expect(created.body.success).toBe(true);
    expect(isValidUlid(created.body.data.id)).toBe(true);
    expect(created.body.data).toMatchObject({
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      to: '+919876543210',
      text: 'Your Order has shipped',
      status: 'QUEUED',
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      version: 1,
    });
    expect(created.body.data.createdAt).toBeDefined();
    expect(created.body.data.updatedAt).toBeDefined();
  });

  it('POST /api/v1/messages enforces required fields, length boundaries, and E.164 phone format', async () => {
    const missingFields = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({});
    expect(missingFields.status).toBe(400);
    expect(missingFields.body.errorCode).toBe('VALIDATION_ERROR');

    const invalidCases = [
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '+919876543210', text: '' },
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '+919876543210', text: '   ' },
      {
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'a'.repeat(4097),
      },
      {
        tenantId: 'tenant-a',
        conversationId: 'c'.repeat(129),
        to: '+919876543210',
        text: 'Valid',
      },
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '919876543210', text: 'Valid' },
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '+019876543210', text: 'Valid' },
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '+123456', text: 'Valid' },
      {
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+1234567890123456',
        text: 'Valid',
      },
      { tenantId: 'tenant-a', conversationId: 'conv-100', to: '+9198765abcd', text: 'Valid' },
    ];

    for (const payload of invalidCases) {
      const res = await request(app)
        .post('/api/v1/messages')
        .set('x-tenant-id', 'tenant-a')
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.errorCode).toBe('VALIDATION_ERROR');
    }

    const tooLongTenant = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 't'.repeat(129))
      .send({
        tenantId: 't'.repeat(129),
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Valid',
      });
    expect(tooLongTenant.status).toBe(400);
    expect(tooLongTenant.body.errorCode).toBe('INVALID_TENANT_ID');

    const maxTenant = 't'.repeat(128);
    const maxBoundary = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', maxTenant)
      .send({
        tenantId: maxTenant,
        conversationId: 'c'.repeat(128),
        to: '+123456789012345',
        text: 'x'.repeat(4096),
      });
    expect(maxBoundary.status).toBe(201);
  });

  it('GET /api/v1/messages/:messageId returns details/timestamps and enforces 404/400 rules', async () => {
    const created = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: '+919876543210',
        text: 'Tenant A secret message',
      });

    const messageId = created.body.data.id as string;

    // Populate status timestamps directly on stored record to verify full DTO serialization
    const stored = store.find((m) => m.id === messageId)!;
    stored.status = 'READ';
    stored.sent_at = new Date('2026-10-16T08:30:01.000Z');
    stored.delivered_at = new Date('2026-10-16T08:30:02.000Z');
    stored.read_at = new Date('2026-10-16T08:30:03.000Z');

    const ownerRead = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.data).toMatchObject({
      id: messageId,
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      status: 'READ',
      sentAt: '2026-10-16T08:30:01.000Z',
      deliveredAt: '2026-10-16T08:30:02.000Z',
      readAt: '2026-10-16T08:30:03.000Z',
      failedAt: null,
    });
    expect(ownerRead.body.data.createdAt).toBeDefined();

    const otherTenantRead = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-b');
    expect(otherTenantRead.status).toBe(404);

    const unknownIdRead = await request(app)
      .get('/api/v1/messages/01ARZ3NDEKTSV4RRFFQ69G5FAV')
      .set('x-tenant-id', 'tenant-a');
    expect(unknownIdRead.status).toBe(404);

    const invalidId = await request(app)
      .get('/api/v1/messages/not-a-ulid')
      .set('x-tenant-id', 'tenant-a');
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.errorCode).toBe('VALIDATION_ERROR');

    const missingTenant = await request(app).get(`/api/v1/messages/${messageId}`);
    expect(missingTenant.status).toBe(400);
    expect(missingTenant.body.errorCode).toBe('MISSING_TENANT_ID');
  });

  it('GET /api/v1/conversations/:conversationId/messages breaks identical-timestamp ties via ULID across pages', async () => {
    fixedTimestampMs = Date.parse('2026-10-16T08:30:00.000Z');
    const createdIds: string[] = [];

    for (const text of ['Msg-1', 'Msg-2', 'Msg-3', 'Msg-4', 'Msg-5']) {
      const res = await request(app)
        .post('/api/v1/messages')
        .set('x-tenant-id', 'tenant-a')
        .send({
          tenantId: 'tenant-a',
          conversationId: 'conv-tiebreak',
          to: '+919876543210',
          text,
        });
      expect(res.status).toBe(201);
      createdIds.push(res.body.data.id as string);
    }

    const page1 = await request(app)
      .get('/api/v1/conversations/conv-tiebreak/messages?limit=2')
      .set('x-tenant-id', 'tenant-a');
    expect(page1.status).toBe(200);
    expect(page1.body.data.map((m: { text: string }) => m.text)).toEqual(['Msg-1', 'Msg-2']);
    expect(page1.body.meta.hasMore).toBe(true);
    expect(page1.body.meta.nextCursor).toBeTruthy();

    const page2 = await request(app)
      .get(
        `/api/v1/conversations/conv-tiebreak/messages?limit=2&cursor=${page1.body.meta.nextCursor}`
      )
      .set('x-tenant-id', 'tenant-a');
    expect(page2.status).toBe(200);
    expect(page2.body.data.map((m: { text: string }) => m.text)).toEqual(['Msg-3', 'Msg-4']);
    expect(page2.body.meta.hasMore).toBe(true);

    const page3 = await request(app)
      .get(
        `/api/v1/conversations/conv-tiebreak/messages?limit=2&cursor=${page2.body.meta.nextCursor}`
      )
      .set('x-tenant-id', 'tenant-a');
    expect(page3.status).toBe(200);
    expect(page3.body.data.map((m: { text: string }) => m.text)).toEqual(['Msg-5']);
    expect(page3.body.meta.hasMore).toBe(false);
    expect(page3.body.meta.nextCursor).toBeNull();

    const walkedIds = [
      ...page1.body.data.map((m: { id: string }) => m.id),
      ...page2.body.data.map((m: { id: string }) => m.id),
      ...page3.body.data.map((m: { id: string }) => m.id),
    ];
    expect(walkedIds).toEqual(createdIds);

    const otherTenantConv = await request(app)
      .get('/api/v1/conversations/conv-tiebreak/messages')
      .set('x-tenant-id', 'tenant-b');
    expect(otherTenantConv.status).toBe(404);
  });

  it('GET /api/v1/conversations/:conversationId/messages enforces limit boundaries (default 20, 1, 100, 0, 101, non-numeric) and malformed cursors', async () => {
    for (let i = 1; i <= 21; i++) {
      await request(app)
        .post('/api/v1/messages')
        .set('x-tenant-id', 'tenant-a')
        .send({
          tenantId: 'tenant-a',
          conversationId: 'conv-limits',
          to: '+919876543210',
          text: `Message ${i}`,
        });
    }

    const defaultPage1 = await request(app)
      .get('/api/v1/conversations/conv-limits/messages')
      .set('x-tenant-id', 'tenant-a');
    expect(defaultPage1.status).toBe(200);
    expect(defaultPage1.body.data).toHaveLength(20);
    expect(defaultPage1.body.meta.hasMore).toBe(true);

    const defaultPage2 = await request(app)
      .get(`/api/v1/conversations/conv-limits/messages?cursor=${defaultPage1.body.meta.nextCursor}`)
      .set('x-tenant-id', 'tenant-a');
    expect(defaultPage2.status).toBe(200);
    expect(defaultPage2.body.data).toHaveLength(1);
    expect(defaultPage2.body.meta.hasMore).toBe(false);
    expect(defaultPage2.body.meta.nextCursor).toBeNull();

    const minLimit = await request(app)
      .get('/api/v1/conversations/conv-limits/messages?limit=1')
      .set('x-tenant-id', 'tenant-a');
    expect(minLimit.status).toBe(200);
    expect(minLimit.body.data).toHaveLength(1);

    const maxLimit = await request(app)
      .get('/api/v1/conversations/conv-limits/messages?limit=100')
      .set('x-tenant-id', 'tenant-a');
    expect(maxLimit.status).toBe(200);
    expect(maxLimit.body.data).toHaveLength(21);
    expect(maxLimit.body.meta.hasMore).toBe(false);

    for (const badQuery of ['limit=0', 'limit=101', 'limit=abc', 'limit=-1']) {
      const badLimit = await request(app)
        .get(`/api/v1/conversations/conv-limits/messages?${badQuery}`)
        .set('x-tenant-id', 'tenant-a');
      expect(badLimit.status).toBe(400);
      expect(badLimit.body.errorCode).toBe('VALIDATION_ERROR');
    }

    const nonJsonCursor = Buffer.from('not-json', 'utf8').toString('base64url');
    for (const badCursor of ['bad!cursor', nonJsonCursor]) {
      const badCursorRes = await request(app)
        .get(`/api/v1/conversations/conv-limits/messages?cursor=${badCursor}`)
        .set('x-tenant-id', 'tenant-a');
      expect(badCursorRes.status).toBe(400);
      expect(badCursorRes.body.errorCode).toBe('INVALID_CURSOR');
    }

    const emptyCursorRes = await request(app)
      .get('/api/v1/conversations/conv-limits/messages?cursor=')
      .set('x-tenant-id', 'tenant-a');
    expect(emptyCursorRes.status).toBe(400);
    expect(emptyCursorRes.body.errorCode).toBe('VALIDATION_ERROR');
  });
});
