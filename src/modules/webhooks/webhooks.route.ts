import { Router, Request, Response, NextFunction } from 'express';
import { webhookIpRateLimiter } from '#middlewares/rate-limiter.middleware.js';
import { validate } from '#middlewares/validate.middleware.js';
import { asyncHandler } from '#shared/utils/async-handler.js';
import { webhooksController } from './webhooks.controller.js';
import { webhooksService } from './webhooks.service.js';
import { ProviderWebhookBodySchema } from './webhooks.schema.js';

const verifyWebhookSecretMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
  const rawSecret = req.headers['x-webhook-secret'];
  const providedSecret = typeof rawSecret === 'string' ? rawSecret : undefined;

  try {
    webhooksService.verifyWebhookSecret(providedSecret);
    next();
  } catch (error) {
    next(error);
  }
};

const router = Router();

router.post(
  '/webhooks/provider',
  webhookIpRateLimiter,
  verifyWebhookSecretMiddleware,
  validate({ body: ProviderWebhookBodySchema }),
  asyncHandler(webhooksController.handleProviderWebhook)
);

export default router;
