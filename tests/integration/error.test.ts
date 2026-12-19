import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '#src/app.js';

describe('Global Error Handling & Standard Envelope Tests', () => {
  const app = createApp();

  it('should return 400 MALFORMED_JSON when request body has broken JSON', async () => {
    const res = await request(app)
      .post('/api/v1/messages')
      .set('Content-Type', 'application/json')
      .send('{"tenantId": "broken-json,');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('MALFORMED_JSON');
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('should return 400 MALFORMED_JSON when webhook body has broken JSON', async () => {
    const res = await request(app)
      .post('/api/v1/webhooks/provider')
      .set('Content-Type', 'application/json')
      .send('{"eventId": "evt-broken",');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('MALFORMED_JSON');
  });

  it('should return 404 with standard envelope for undefined endpoints and echo x-request-id', async () => {
    const res = await request(app)
      .get('/api/v1/non-existent-endpoint')
      .set('x-request-id', 'trace-req-123');

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('NOT_FOUND');
    expect(res.body.timestamp).toBeDefined();
    expect(res.headers['x-request-id']).toBe('trace-req-123');

    const postMissing = await request(app).post('/unknown/nested/route').send({});
    expect(postMissing.status).toBe(404);
    expect(postMissing.body.errorCode).toBe('NOT_FOUND');
  });
});
