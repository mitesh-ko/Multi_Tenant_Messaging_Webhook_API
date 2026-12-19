import { describe, it, expect } from 'vitest';
import { maskPhoneNumber } from '#shared/utils/mask.js';

describe('Phone Masking Utility (Unit Tests)', () => {
  it('masks middle digits while keeping country prefix and last 4 digits', () => {
    expect(maskPhoneNumber('+919876543210')).toBe('+91******3210');
    expect(maskPhoneNumber('+14155552671')).toBe('+14*****2671');
  });

  it('handles short and non-prefixed phone numbers safely', () => {
    expect(maskPhoneNumber('9876543210')).toBe('98****3210');
    expect(maskPhoneNumber('123456')).toBe('**3456');
    expect(maskPhoneNumber('1234')).toBe('****');
  });
});
