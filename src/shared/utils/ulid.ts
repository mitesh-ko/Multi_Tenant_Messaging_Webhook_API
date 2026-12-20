import { randomBytes } from 'crypto';
import { DateUtil } from '#shared/utils/date.util.js';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

export const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

let lastTimestamp = 0;
let lastRandomValues: number[] = new Array<number>(RANDOM_LENGTH).fill(0);

const encodeTime = (now: number): string => {
  let remaining = now;
  let result = '';
  for (let i = 0; i < TIME_LENGTH; i++) {
    const mod = remaining % 32;
    result = CROCKFORD_ALPHABET[mod] + result;
    remaining = Math.floor(remaining / 32);
  }
  return result;
};

const generateRandomBase32Values = (): number[] => {
  const bytes = randomBytes(RANDOM_LENGTH);
  const values: number[] = new Array<number>(RANDOM_LENGTH);
  for (let i = 0; i < RANDOM_LENGTH; i++) {
    values[i] = bytes[i] & 31;
  }
  return values;
};

const incrementRandomValues = (values: number[]): number[] => {
  const next = [...values];
  for (let i = RANDOM_LENGTH - 1; i >= 0; i--) {
    if (next[i] < 31) {
      next[i] += 1;
      return next;
    }
    next[i] = 0;
  }
  return generateRandomBase32Values();
};

const encodeRandom = (values: number[]): string => {
  let result = '';
  for (let i = 0; i < RANDOM_LENGTH; i++) {
    result += CROCKFORD_ALPHABET[values[i]];
  }
  return result;
};

/**
 * Generates a 26-character monotonic ULID (Crockford Base32).
 */
export const generateUlid = (timestampMs = DateUtil.toTimestamp()): string => {
  if (timestampMs <= lastTimestamp) {
    lastRandomValues = incrementRandomValues(lastRandomValues);
    return `${encodeTime(lastTimestamp)}${encodeRandom(lastRandomValues)}`;
  }

  lastTimestamp = timestampMs;
  lastRandomValues = generateRandomBase32Values();
  return `${encodeTime(lastTimestamp)}${encodeRandom(lastRandomValues)}`;
};

export const isValidUlid = (value: string): boolean => ULID_REGEX.test(value);
