import { Request, Response } from 'express';
import { ApiResponse } from '#shared/utils/api-response.js';
import { WebhooksService, webhooksService } from './webhooks.service.js';
import type { ProviderWebhookDto } from './webhooks.schema.js';

export class WebhooksController {
  constructor(private readonly service: WebhooksService = webhooksService) {}

  public handleProviderWebhook = async (req: Request, res: Response): Promise<void> => {
    const rawSecret = req.headers['x-webhook-secret'];
    const providedSecret = typeof rawSecret === 'string' ? rawSecret : undefined;
    const body = req.body as ProviderWebhookDto;

    const correlationId = typeof req.id === 'string' ? req.id : undefined;

    const outcome = await this.service.ingestProviderWebhook(body, providedSecret, correlationId);
    ApiResponse.success(res, outcome.message, outcome.data, outcome.statusCode);
  };
}

export const webhooksController = new WebhooksController();
