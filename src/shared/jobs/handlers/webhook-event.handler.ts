import type { IJobHandler, JobContext } from '../job.types.js';

export const WEBHOOK_EVENT_JOB_NAME = 'webhook:process-event';

export interface WebhookEventJobPayload {
  eventId: string;
  correlationId?: string;
}

export class WebhookEventHandler implements IJobHandler<WebhookEventJobPayload, void> {
  public readonly name = WEBHOOK_EVENT_JOB_NAME;

  public async handle(payload: WebhookEventJobPayload, context: JobContext): Promise<void> {
    const { webhooksService } = await import('#modules/webhooks/webhooks.service.js');
    await webhooksService.processWebhookEvent(payload.eventId, {
      attempt: context.attemptsMade + 1,
      maxAttempts: context.maxAttempts,
      correlationId: payload.correlationId,
    });
  }
}
