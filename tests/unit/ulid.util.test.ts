import { describe, it, expect } from 'vitest';
import { generateUlid, isValidUlid, ULID_REGEX } from '#shared/utils/ulid.js';

describe('ULID Utility (Unit Tests)', () => {
  it('generates valid 26-character Crockford Base32 ULIDs', () => {
    const id = generateUlid();
    expect(id).toHaveLength(26);
    expect(ULID_REGEX.test(id)).toBe(true);
    expect(isValidUlid(id)).toBe(true);
  });

  it('generates strictly monotonic ULIDs within the same millisecond', () => {
    const fixedTimestamp = 1760603400000;
    const ids = Array.from({ length: 20 }, () => generateUlid(fixedTimestamp));

    for (let i = 1; i < ids.length; i++) {
      expect(ids[i] > ids[i - 1]).toBe(true);
    }
  });

  it('rejects malformed ULID strings', () => {
    expect(isValidUlid('')).toBe(false);
    expect(isValidUlid('too-short')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAI')).toBe(false); // contains disallowed 'I'
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAO')).toBe(false); // contains disallowed 'O'
  });
});
