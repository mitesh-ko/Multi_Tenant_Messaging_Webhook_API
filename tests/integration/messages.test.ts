import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '#src/app.js';
import { messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageRecord } from '#modules/messages/messages.schema.js';
import type { CursorPayload } from '#shared/utils/cursor.js';

describe('Messages API Integration Tests', () => {
  const app = createApp();
  let store: MessageRecord[] = [];

  beforeEach(() => {
    store = [];

    vi.spyOn(messagesRepository, 'insert').mockImplementation(async (input) => {
      const now = new Date();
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

  it('POST /api/v1/messages creates a QUEUED message and enforces tenant match + validation', async () => {
    const missingHeader = await request(app).post('/api/v1/messages').send({
      tenantId: 'tenant-a',
      conversationId: 'conv-100',
      to: '+919876543210',
      text: 'Hello',
    });
    expect(missingHeader.status).toBe(400);
    expect(missingHeader.body.errorCode).toBe('MISSING_TENANT_ID');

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

    const invalidPayload = await request(app)
      .post('/api/v1/messages')
      .set('x-tenant-id', 'tenant-a')
      .send({
        tenantId: 'tenant-a',
        conversationId: 'conv-100',
        to: 'bad-phone',
        text: '',
      });
    expect(invalidPayload.status).toBe(400);
    expect(invalidPayload.body.errorCode).toBe('VALIDATION_ERROR');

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
    expect(created.body.data.status).toBe('QUEUED');
    expect(created.body.data.tenantId).toBe('tenant-a');
    expect(created.body.data.id).toHaveLength(26);
  });

  it('GET /api/v1/messages/:messageId enforces tenant isolation with 404', async () => {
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

    const ownerRead = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-a');
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.data.id).toBe(messageId);

    const otherTenantRead = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-b');
    expect(otherTenantRead.status).toBe(404);

    const invalidId = await request(app)
      .get('/api/v1/messages/not-a-ulid')
      .set('x-tenant-id', 'tenant-a');
    expect(invalidId.status).toBe(400);
  });

  it('GET /api/v1/conversations/:conversationId/messages walks stable cursor pages and isolates tenants', async () => {
    for (const text of ['First', 'Second', 'Third']) {
      await request(app)
        .post('/api/v1/messages')
        .set('x-tenant-id', 'tenant-a')
        .send({
          tenantId: 'tenant-a',
          conversationId: 'conv-100',
          to: '+919876543210',
          text,
        });
    }

    const page1 = await request(app)
      .get('/api/v1/conversations/conv-100/messages?limit=2')
      .set('x-tenant-id', 'tenant-a');

    expect(page1.status).toBe(200);
    expect(page1.body.data.map((m: { text: string }) => m.text)).toEqual(['First', 'Second']);
    expect(page1.body.meta.hasMore).toBe(true);
    expect(page1.body.meta.nextCursor).toBeTruthy();

    const page2 = await request(app)
      .get(`/api/v1/conversations/conv-100/messages?limit=2&cursor=${page1.body.meta.nextCursor}`)
      .set('x-tenant-id', 'tenant-a');

    expect(page2.status).toBe(200);
    expect(page2.body.data.map((m: { text: string }) => m.text)).toEqual(['Third']);
    expect(page2.body.meta.hasMore).toBe(false);
    expect(page2.body.meta.nextCursor).toBeNull();

    const otherTenantConv = await request(app)
      .get('/api/v1/conversations/conv-100/messages')
      .set('x-tenant-id', 'tenant-b');
    expect(otherTenantConv.status).toBe(404);

    const badCursor = await request(app)
      .get('/api/v1/conversations/conv-100/messages?cursor=bad!cursor')
      .set('x-tenant-id', 'tenant-a');
    expect(badCursor.status).toBe(400);

    const badLimit = await request(app)
      .get('/api/v1/conversations/conv-100/messages?limit=500')
      .set('x-tenant-id', 'tenant-a');
    expect(badLimit.status).toBe(400);
  });
});
