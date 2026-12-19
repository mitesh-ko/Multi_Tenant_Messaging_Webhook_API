import { Request, Response, NextFunction } from 'express';
import { BadRequestError } from '#errors/index.js';

const TENANT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

/**
 * Extracts and validates the `x-tenant-id` header as the authenticated tenant context.
 */
export const tenantMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
  const rawHeader = req.headers['x-tenant-id'];

  if (Array.isArray(rawHeader)) {
    next(new BadRequestError('Multiple x-tenant-id headers are not allowed', 'INVALID_TENANT_ID'));
    return;
  }

  const tenantId = typeof rawHeader === 'string' ? rawHeader.trim() : '';

  if (!tenantId) {
    next(new BadRequestError('Missing required x-tenant-id header', 'MISSING_TENANT_ID'));
    return;
  }

  if (!TENANT_ID_PATTERN.test(tenantId)) {
    next(
      new BadRequestError(
        'Invalid x-tenant-id format. Must be 1-128 characters using letters, numbers, ".", "_", or "-"',
        'INVALID_TENANT_ID'
      )
    );
    return;
  }

  req.tenantId = tenantId;
  next();
};
