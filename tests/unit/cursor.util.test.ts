import { describe, it, expect } from 'vitest';
import { encodeCursor, decodeCursor } from '#shared/utils/cursor.js';
import { BadRequestError } from '#errors/index.js';
import { generateUlid } from '#shared/utils/ulid.js';

describe('Cursor Pagination Utility (Unit Tests)', () => {
  it('round-trips a valid (createdAt, id) cursor', () => {
    const id = generateUlid();
    const createdAt = '2026-10-16T08:30:00.123Z';
    const encoded = encodeCursor({ createdAt, id });

    expect(typeof encoded).toBe('string');
    expect(encoded.length).toBeGreaterThan(0);

    const decoded = decodeCursor(encoded);
    expect(decoded).toEqual({ createdAt, id });
  });

  it('rejects malformed base64, invalid JSON, and invalid payload fields', () => {
    expect(() => decodeCursor('')).toThrow(BadRequestError);
    expect(() => decodeCursor('not!valid!cursor!')).toThrow(BadRequestError);

    const nonJson = Buffer.from('plain-text', 'utf8').toString('base64url');
    expect(() => decodeCursor(nonJson)).toThrow(BadRequestError);

    const badDate = Buffer.from(
      JSON.stringify({ createdAt: 'not-a-date', id: generateUlid() }),
      'utf8'
    ).toString('base64url');
    expect(() => decodeCursor(badDate)).toThrow(BadRequestError);

    const badId = Buffer.from(
      JSON.stringify({ createdAt: '2026-10-16T08:30:00.000Z', id: 'bad-id' }),
      'utf8'
    ).toString('base64url');
    expect(() => decodeCursor(badId)).toThrow(BadRequestError);

    for (const badObject of [
      null,
      'string-primitive',
      123,
      { createdAt: '2026-10-16T08:30:00.000Z' },
      { id: generateUlid() },
      { createdAt: 12345, id: generateUlid() },
      { createdAt: '2026-10-16T08:30:00.000Z', id: 12345 },
    ]) {
      const encodedBad = Buffer.from(JSON.stringify(badObject), 'utf8').toString('base64url');
      expect(() => decodeCursor(encodedBad)).toThrow(BadRequestError);
    }
  });

  it('normalizes timezone offset createdAt values to UTC ISO strings', () => {
    const id = generateUlid();
    const encoded = encodeCursor({ createdAt: '2026-10-16T14:00:00.000+05:30', id });
    expect(decodeCursor(encoded)).toEqual({
      createdAt: '2026-10-16T08:30:00.000Z',
      id,
    });
  });

  it('throws BadRequestError when encoding invalid date or id', () => {
    expect(() => encodeCursor({ createdAt: 'invalid', id: generateUlid() })).toThrow(BadRequestError);
    expect(() =>
      encodeCursor({ createdAt: '2026-10-16T08:30:00.000Z', id: 'invalid' })
    ).toThrow(BadRequestError);
  });
});
