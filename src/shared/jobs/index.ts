import { JobRegistry } from './job-registry.js';
import { WebhookEventHandler } from './handlers/webhook-event.handler.js';
import { WebhookSweeperHandler } from './sweeper.js';

export const registerCoreJobHandlers = (): void => {
  if (!JobRegistry.hasHandler('webhook:process-event')) {
    JobRegistry.register(new WebhookEventHandler());
  }
  if (!JobRegistry.hasHandler('webhook:sweep-pending')) {
    JobRegistry.register(new WebhookSweeperHandler());
  }
};

registerCoreJobHandlers();

export * from './job.types.js';
export * from './job-registry.js';
export * from './job-dispatcher.js';
export * from './job-worker.js';
export * from './sweeper.js';
export * from './handlers/webhook-event.handler.js';
