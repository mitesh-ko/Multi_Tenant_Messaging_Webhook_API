import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';
import { webhooksRepository, WebhooksRepository } from '#modules/webhooks/webhooks.repository.js';
import { JobDispatcher } from './job-dispatcher.js';
import { WEBHOOK_EVENT_JOB_NAME } from './handlers/webhook-event.handler.js';
import type { IJobHandler } from './job.types.js';

export const WEBHOOK_SWEEPER_JOB_NAME = 'webhook:sweep-pending';

export const sweepPendingWebhookEvents = async (
  repo: WebhooksRepository = webhooksRepository,
  minAgeMs = env.WEBHOOK_SWEEPER_MIN_AGE_MS
): Promise<number> => {
  const stuckEvents = await repo.findStuckPendingEvents(minAgeMs);
  let reEnqueued = 0;

  for (const event of stuckEvents) {
    try {
      await JobDispatcher.dispatch(
        WEBHOOK_EVENT_JOB_NAME,
        { eventId: event.event_id },
        {
          jobId: `webhook-${event.event_id}`,
          attempts: env.WEBHOOK_MAX_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: env.WEBHOOK_BACKOFF_MS,
          },
        }
      );
      reEnqueued += 1;
    } catch (error) {
      logger.warn(
        {
          eventId: event.event_id,
          err: error instanceof Error ? error.message : String(error),
        },
        'Sweeper failed to re-enqueue stuck pending webhook event'
      );
    }
  }

  if (reEnqueued > 0) {
    logger.info({ reEnqueued }, 'Sweeper re-enqueued stuck pending webhook events');
  }

  return reEnqueued;
};

export class WebhookSweeperHandler implements IJobHandler<Record<string, never>, number> {
  public readonly name = WEBHOOK_SWEEPER_JOB_NAME;

  public async handle(): Promise<number> {
    return sweepPendingWebhookEvents();
  }
}
