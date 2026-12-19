import { NextFunction, Request, RequestHandler, Response } from 'express';
import { env } from '#config/env.config.js';
import { TooManyRequestsError } from '#errors/index.js';
import { TokenBucketLimiter } from '#shared/rate-limit/index.js';

export interface TokenBucketMiddlewareOptions {
  capacity: number;
  refillPerSec: number;
  keyGenerator: (req: Request) => string;
  message?: string;
  limiter?: TokenBucketLimiter;
}

export const createTokenBucketMiddleware = (
  options: TokenBucketMiddlewareOptions
): RequestHandler => {
  const limiter =
    options.limiter ??
    new TokenBucketLimiter({
      capacity: options.capacity,
      refillPerSec: options.refillPerSec,
    });

  const errorMessage =
    options.message ?? 'Too many requests, please try again later.';

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const key = options.keyGenerator(req);
      const result = await limiter.consume(key);

      res.setHeader('X-RateLimit-Limit', String(result.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        const retryAfterSeconds = Math.max(1, Math.ceil(result.retryAfterSeconds));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        next(new TooManyRequestsError(errorMessage, 'RATE_LIMIT_EXCEEDED'));
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

export const apiTenantRateLimiter = createTokenBucketMiddleware({
  capacity: env.API_RATE_LIMIT_CAPACITY,
  refillPerSec: env.API_RATE_LIMIT_REFILL_PER_SEC,
  keyGenerator: (req: Request) => `tenant:${req.tenantId ?? 'anonymous'}`,
  message: 'Too many requests for this tenant, please try again later.',
});

export const webhookIpRateLimiter = createTokenBucketMiddleware({
  capacity: env.WEBHOOK_RATE_LIMIT_CAPACITY,
  refillPerSec: env.WEBHOOK_RATE_LIMIT_REFILL_PER_SEC,
  keyGenerator: (req: Request) => `webhook:${req.ip || 'unknown'}`,
  message: 'Too many webhook requests from this IP, please try again later.',
});
