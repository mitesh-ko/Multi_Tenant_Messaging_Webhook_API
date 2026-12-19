import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';

describe('API & Webhook Token-Bucket Rate Limiting Integration Tests', () => {
  const envKeys = [
    'API_RATE_LIMIT_CAPACITY',
    'API_RATE_LIMIT_REFILL_PER_SEC',
    'WEBHOOK_RATE_LIMIT_CAPACITY',
    'WEBHOOK_RATE_LIMIT_REFILL_PER_SEC',
    'REDIS_ENABLED',
  ] as const;

  const originalEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]])
  );

  afterEach(() => {
    for (const key of envKeys) {
      const originalValue = originalEnv[key];
      if (originalValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalValue;
      }
    }

    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('enforces per-tenant API rate limits with X-RateLimit-* and Retry-After headers while isolating other tenants', async () => {
    process.env.REDIS_ENABLED = 'false';
    process.env.API_RATE_LIMIT_CAPACITY = '3';
    process.env.API_RATE_LIMIT_REFILL_PER_SEC = '0.1';
    vi.resetModules();

    const { createApp } = await import('#src/app.js');
    const { messagesRepository } = await import('#modules/messages/messages.repository.js');

    const messageId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    vi.spyOn(messagesRepository, 'findByIdForTenant').mockResolvedValue({
      id: messageId,
      tenant_id: 'tenant-b',
      conversation_id: 'conv-1',
      to_number: '+919876543210',
      body: 'Hello',
      status: 'QUEUED',
      created_at: new Date('2026-10-16T08:00:00.000Z'),
      sent_at: null,
      delivered_at: null,
      read_at: null,
      failed_at: null,
      updated_at: new Date('2026-10-16T08:00:00.000Z'),
      version: 1,
    });

    const app = createApp();

    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .get('/api/v1/messages/not-a-ulid')
        .set('x-tenant-id', 'tenant-a');
      expect(res.status).toBe(400);
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(2 - i));
    }

    const throttled = await request(app)
      .get('/api/v1/messages/not-a-ulid')
      .set('x-tenant-id', 'tenant-a');
    expect(throttled.status).toBe(429);
    expect(throttled.body.success).toBe(false);
    expect(throttled.body.errorCode).toBe('RATE_LIMIT_EXCEEDED');
    expect(throttled.headers['x-ratelimit-limit']).toBe('3');
    expect(throttled.headers['x-ratelimit-remaining']).toBe('0');
    expect(throttled.headers['retry-after']).toBeDefined();
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Separate tenant bucket remains unaffected and can serve requests
    const tenantBRes = await request(app)
      .get(`/api/v1/messages/${messageId}`)
      .set('x-tenant-id', 'tenant-b');
    expect(tenantBRes.status).toBe(200);
    expect(tenantBRes.headers['x-ratelimit-limit']).toBe('3');
    expect(tenantBRes.headers['x-ratelimit-remaining']).toBe('2');

    const tenantBValidation = await request(app)
      .get('/api/v1/messages/not-a-ulid')
      .set('x-tenant-id', 'tenant-b');
    expect(tenantBValidation.status).toBe(400);
    expect(tenantBValidation.headers['x-ratelimit-remaining']).toBe('1');
  });

  it('enforces webhook IP rate limits on POST /api/v1/webhooks/provider and isolates distinct client IPs', async () => {
    process.env.REDIS_ENABLED = 'false';
    process.env.WEBHOOK_RATE_LIMIT_CAPACITY = '2';
    process.env.WEBHOOK_RATE_LIMIT_REFILL_PER_SEC = '0.1';
    vi.resetModules();

    const { createApp } = await import('#src/app.js');
    const app = createApp();

    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post('/api/v1/webhooks/provider')
        .set('x-forwarded-for', '203.0.113.10')
        .send({});
      expect(res.status).toBe(400);
      expect(res.headers['x-ratelimit-limit']).toBe('2');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(1 - i));
    }

    const throttled = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-forwarded-for', '203.0.113.10')
      .send({});
    expect(throttled.status).toBe(429);
    expect(throttled.body.success).toBe(false);
    expect(throttled.body.errorCode).toBe('RATE_LIMIT_EXCEEDED');
    expect(throttled.headers['x-ratelimit-limit']).toBe('2');
    expect(throttled.headers['x-ratelimit-remaining']).toBe('0');
    expect(throttled.headers['retry-after']).toBeDefined();
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Distinct IP is still allowed
    const otherIpRes = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('x-forwarded-for', '203.0.113.11')
      .send({});
    expect(otherIpRes.status).toBe(400);
    expect(otherIpRes.headers['x-ratelimit-limit']).toBe('2');
    expect(otherIpRes.headers['x-ratelimit-remaining']).toBe('1');
  });
});
