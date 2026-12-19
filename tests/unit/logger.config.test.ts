import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { logger } from '#config/logger.config.js';
import { maskPhoneNumber } from '#shared/utils/mask.js';

interface PinoInternalStream {
  write: (chunk: string) => void;
}

const getPinoStream = (): PinoInternalStream => {
  return (logger as unknown as Record<symbol, PinoInternalStream>)[pino.symbols.streamSym];
};

describe('Logger Redaction Configuration (Unit Tests)', () => {
  const originalLevel = logger.level;

  afterEach(() => {
    logger.level = originalLevel;
    vi.restoreAllMocks();
  });

  it('redacts sensitive headers, request body fields, secrets, passwords, and phone numbers', () => {
    logger.level = 'info';
    const capturedLines: string[] = [];
    vi.spyOn(getPinoStream(), 'write').mockImplementation((chunk: string) => {
      capturedLines.push(chunk);
    });

    logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer top-secret-jwt',
            cookie: 'sid=secret-cookie-value',
            'x-webhook-secret': 'webhook-hmac-secret',
            'x-tenant-id': 'tenant-a',
          },
          body: {
            text: 'Your OTP is 492011',
            body: 'Duplicate body text',
            to: '+919876543210',
          },
        },
        credentials: {
          password: 'db-password-123',
          secret: 'api-key-xyz',
        },
        messageMeta: {
          text: 'Private message content',
          body: 'Private message body',
          toNumber: '+919876543210',
          maskedTo: maskPhoneNumber('+919876543210'),
          eventId: 'evt-001',
        },
      },
      'Redaction verification log'
    );

    expect(capturedLines).toHaveLength(1);
    const serialized = capturedLines[0];

    expect(serialized).not.toContain('top-secret-jwt');
    expect(serialized).not.toContain('secret-cookie-value');
    expect(serialized).not.toContain('webhook-hmac-secret');
    expect(serialized).not.toContain('Your OTP is 492011');
    expect(serialized).not.toContain('Duplicate body text');
    expect(serialized).not.toContain('db-password-123');
    expect(serialized).not.toContain('api-key-xyz');
    expect(serialized).not.toContain('Private message content');
    expect(serialized).not.toContain('Private message body');
    expect(serialized).not.toContain('+919876543210');

    const parsed = JSON.parse(serialized) as {
      req: {
        headers: Record<string, string>;
        body: string;
      };
      credentials: Record<string, string>;
      messageMeta: Record<string, string>;
    };

    expect(parsed.req.headers.authorization).toBe('[REDACTED]');
    expect(parsed.req.headers.cookie).toBe('[REDACTED]');
    expect(parsed.req.headers['x-webhook-secret']).toBe('[REDACTED]');
    expect(parsed.req.headers['x-tenant-id']).toBe('tenant-a');
    expect(parsed.req.body).toBe('[REDACTED]');
    expect(parsed.credentials.password).toBe('[REDACTED]');
    expect(parsed.credentials.secret).toBe('[REDACTED]');
    expect(parsed.messageMeta.text).toBe('[REDACTED]');
    expect(parsed.messageMeta.body).toBe('[REDACTED]');
    expect(parsed.messageMeta.toNumber).toBe('[REDACTED]');
    expect(parsed.messageMeta.maskedTo).toBe('+91******3210');
    expect(parsed.messageMeta.eventId).toBe('evt-001');
  });
});
