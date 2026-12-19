import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';

const REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export const requestIdMiddleware = (req: Request, res: Response, next: NextFunction): void => {
  const rawHeader = req.headers['x-request-id'];
  const candidate = typeof rawHeader === 'string' ? rawHeader.trim() : '';
  const requestId = candidate && REQUEST_ID_PATTERN.test(candidate) ? candidate : randomUUID();

  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
};
