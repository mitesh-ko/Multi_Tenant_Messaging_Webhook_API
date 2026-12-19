import { describe, it, expect, vi } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import { tenantMiddleware } from '#middlewares/tenant.middleware.js';
import { BadRequestError } from '#errors/index.js';

const createMockRequest = (headerValue?: string | string[]): Request =>
  ({
    headers: headerValue !== undefined ? { 'x-tenant-id': headerValue } : {},
  }) as unknown as Request;

describe('tenantMiddleware (Unit Tests)', () => {
  const res = {} as Response;

  it('attaches trimmed tenantId and calls next() when header is valid', () => {
    const req = createMockRequest('  tenant-a_01.prod  ');
    const next = vi.fn() as unknown as NextFunction;

    tenantMiddleware(req, res, next);

    expect(req.tenantId).toBe('tenant-a_01.prod');
    expect(next).toHaveBeenCalledWith();
  });

  it('passes BadRequestError (MISSING_TENANT_ID) when header is missing or blank', () => {
    const reqMissing = createMockRequest();
    const nextMissing = vi.fn();
    tenantMiddleware(reqMissing, res, nextMissing as unknown as NextFunction);

    expect(nextMissing).toHaveBeenCalledTimes(1);
    const errMissing = nextMissing.mock.calls[0][0] as BadRequestError;
    expect(errMissing).toBeInstanceOf(BadRequestError);
    expect(errMissing.statusCode).toBe(400);
    expect(errMissing.errorCode).toBe('MISSING_TENANT_ID');

    const reqBlank = createMockRequest('   ');
    const nextBlank = vi.fn();
    tenantMiddleware(reqBlank, res, nextBlank as unknown as NextFunction);

    const errBlank = nextBlank.mock.calls[0][0] as BadRequestError;
    expect(errBlank).toBeInstanceOf(BadRequestError);
    expect(errBlank.errorCode).toBe('MISSING_TENANT_ID');
  });

  it('passes BadRequestError (INVALID_TENANT_ID) when header has invalid characters or array', () => {
    const reqBad = createMockRequest('tenant with spaces');
    const nextBad = vi.fn();
    tenantMiddleware(reqBad, res, nextBad as unknown as NextFunction);

    const errBad = nextBad.mock.calls[0][0] as BadRequestError;
    expect(errBad).toBeInstanceOf(BadRequestError);
    expect(errBad.statusCode).toBe(400);
    expect(errBad.errorCode).toBe('INVALID_TENANT_ID');

    const reqArray = createMockRequest(['tenant-a', 'tenant-b']);
    const nextArray = vi.fn();
    tenantMiddleware(reqArray, res, nextArray as unknown as NextFunction);

    const errArray = nextArray.mock.calls[0][0] as BadRequestError;
    expect(errArray).toBeInstanceOf(BadRequestError);
    expect(errArray.errorCode).toBe('INVALID_TENANT_ID');

    const reqTooLong = createMockRequest('a'.repeat(129));
    const nextTooLong = vi.fn();
    tenantMiddleware(reqTooLong, res, nextTooLong as unknown as NextFunction);

    const errTooLong = nextTooLong.mock.calls[0][0] as BadRequestError;
    expect(errTooLong).toBeInstanceOf(BadRequestError);
    expect(errTooLong.errorCode).toBe('INVALID_TENANT_ID');
  });

  it('accepts maximum 128-character tenantId header', () => {
    const maxTenant = 't'.repeat(128);
    const req = createMockRequest(maxTenant);
    const next = vi.fn() as unknown as NextFunction;

    tenantMiddleware(req, res, next);

    expect(req.tenantId).toBe(maxTenant);
    expect(next).toHaveBeenCalledWith();
  });
});
