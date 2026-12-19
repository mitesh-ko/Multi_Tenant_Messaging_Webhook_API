import { Router } from 'express';
import { webhookIpRateLimiter } from '#middlewares/rate-limiter.middleware.js';
import { validate } from '#middlewares/validate.middleware.js';
import { asyncHandler } from '#shared/utils/async-handler.js';
import { webhooksController } from './webhooks.controller.js';
import { ProviderWebhookBodySchema } from './webhooks.schema.js';

const router = Router();

router.post(
  '/webhooks/provider',
  webhookIpRateLimiter,
  validate({ body: ProviderWebhookBodySchema }),
  asyncHandler(webhooksController.handleProviderWebhook)
);

export default router;
