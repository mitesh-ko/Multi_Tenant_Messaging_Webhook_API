import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';

describe('API Rate Limiting Integration Tests', () => {
  const originalMax = process.env.RATE_LIMIT_MAX;
  const originalWindow = process.env.RATE_LIMIT_WINDOW_MS;

  afterEach(() => {
    if (originalMax === undefined) {
      delete process.env.RATE_LIMIT_MAX;
    } else {
      process.env.RATE_LIMIT_MAX = originalMax;
    }

    if (originalWindow === undefined) {
      delete process.env.RATE_LIMIT_WINDOW_MS;
    } else {
      process.env.RATE_LIMIT_WINDOW_MS = originalWindow;
    }

    vi.resetModules();
  });

  it('returns 429 RATE_LIMIT_EXCEEDED with RateLimit-* and Retry-After headers when quota is exceeded', async () => {
    process.env.RATE_LIMIT_MAX = '3';
    process.env.RATE_LIMIT_WINDOW_MS = '60000';
    vi.resetModules();

    const { createApp } = await import('#src/app.js');
    const app = createApp();

    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/api/v1/messages/not-a-ulid').set('x-tenant-id', 't-rl');
      expect(res.status).toBe(400);
      expect(res.headers['ratelimit-limit']).toBe('3');
      expect(res.headers['ratelimit-remaining']).toBe(String(2 - i));
    }

    const throttled = await request(app)
      .get('/api/v1/messages/not-a-ulid')
      .set('x-tenant-id', 't-rl');
    expect(throttled.status).toBe(429);
    expect(throttled.body.success).toBe(false);
    expect(throttled.body.errorCode).toBe('RATE_LIMIT_EXCEEDED');
    expect(throttled.headers['retry-after']).toBeDefined();
    expect(throttled.headers['ratelimit-remaining']).toBe('0');
  });
});
