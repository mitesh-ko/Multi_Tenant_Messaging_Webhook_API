import { BadRequestError } from '#errors/index.js';
import { DateUtil } from '#shared/utils/date.util.js';
import { isValidUlid } from '#shared/utils/ulid.js';

export interface CursorPayload {
  createdAt: string;
  id: string;
}

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Encodes a `(createdAt, id)` keyset position into an opaque base64url cursor.
 */
export const encodeCursor = (payload: CursorPayload): string => {
  const parsedMs = DateUtil.toTimestamp(payload.createdAt);
  if (Number.isNaN(parsedMs) || !isValidUlid(payload.id)) {
    throw new BadRequestError('Invalid cursor payload', 'INVALID_CURSOR');
  }

  const normalized: CursorPayload = {
    createdAt: DateUtil.toUTCISOString(parsedMs),
    id: payload.id,
  };

  return Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url');
};

/**
 * Decodes and validates an opaque keyset pagination cursor.
 */
export const decodeCursor = (cursor: string): CursorPayload => {
  const trimmed = cursor.trim();
  if (!trimmed || !BASE64URL_REGEX.test(trimmed)) {
    throw new BadRequestError('Malformed pagination cursor', 'INVALID_CURSOR');
  }

  try {
    const json = Buffer.from(trimmed, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('createdAt' in parsed) ||
      !('id' in parsed)
    ) {
      throw new BadRequestError('Malformed pagination cursor', 'INVALID_CURSOR');
    }

    const { createdAt, id } = parsed as { createdAt: unknown; id: unknown };

    if (typeof createdAt !== 'string' || typeof id !== 'string') {
      throw new BadRequestError('Malformed pagination cursor', 'INVALID_CURSOR');
    }

    const parsedMs = DateUtil.toTimestamp(createdAt);
    if (Number.isNaN(parsedMs) || !isValidUlid(id)) {
      throw new BadRequestError('Malformed pagination cursor', 'INVALID_CURSOR');
    }

    return {
      createdAt: DateUtil.toUTCISOString(parsedMs),
      id,
    };
  } catch (error) {
    if (error instanceof BadRequestError) {
      throw error;
    }
    throw new BadRequestError('Malformed pagination cursor', 'INVALID_CURSOR');
  }
};
