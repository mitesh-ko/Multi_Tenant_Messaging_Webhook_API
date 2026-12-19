import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { JobDispatcher } from '#shared/jobs/job-dispatcher.js';
import type { WebhookTransitionResult } from '#modules/webhooks/transitions.js';

export type WebhookReceivedOutcome =
  | 'accepted'
  | 'duplicate'
  | 'conflict'
  | 'unknown_message'
  | 'invalid_secret';

export type QueueDepthState = 'waiting' | 'active' | 'delayed' | 'failed' | 'dlq';

export class MetricsService {
  public readonly register: Registry;
  public readonly webhookEventsReceivedTotal: Counter<'outcome'>;
  public readonly webhookEventsProcessedTotal: Counter<'result'>;
  public readonly webhookEventsFailedTotal: Counter<'dead'>;
  public readonly webhookQueueDepth: Gauge<'state'>;
  public readonly webhookProcessingDurationSeconds: Histogram<'result'>;
  public readonly httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status_code'>;

  constructor() {
    this.register = new Registry();
    collectDefaultMetrics({ register: this.register });

    this.webhookEventsReceivedTotal = new Counter({
      name: 'webhook_events_received_total',
      help: 'Total number of provider webhook events received by outcome',
      labelNames: ['outcome'] as const,
      registers: [this.register],
    });

    this.webhookEventsProcessedTotal = new Counter({
      name: 'webhook_events_processed_total',
      help: 'Total number of webhook events processed by transition result',
      labelNames: ['result'] as const,
      registers: [this.register],
    });

    this.webhookEventsFailedTotal = new Counter({
      name: 'webhook_events_failed_total',
      help: 'Total number of webhook event processing failures',
      labelNames: ['dead'] as const,
      registers: [this.register],
    });

    this.webhookQueueDepth = new Gauge({
      name: 'webhook_queue_depth',
      help: 'Current number of webhook jobs by queue state',
      labelNames: ['state'] as const,
      registers: [this.register],
    });

    this.webhookProcessingDurationSeconds = new Histogram({
      name: 'webhook_processing_duration_seconds',
      help: 'Duration of webhook event processing in seconds',
      labelNames: ['result'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.register],
    });

    this.httpRequestDurationSeconds = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'Duration of HTTP requests in seconds',
      labelNames: ['method', 'route', 'status_code'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.register],
    });
  }

  public recordWebhookReceived(outcome: WebhookReceivedOutcome): void {
    this.webhookEventsReceivedTotal.inc({ outcome });
  }

  public recordWebhookProcessed(result: WebhookTransitionResult, durationSeconds: number): void {
    this.webhookEventsProcessedTotal.inc({ result });
    this.webhookProcessingDurationSeconds.observe({ result }, durationSeconds);
  }

  public recordWebhookFailed(dead: boolean): void {
    this.webhookEventsFailedTotal.inc({ dead: dead ? 'true' : 'false' });
  }

  public observeHttpDuration(
    method: string,
    route: string,
    statusCode: number,
    durationSeconds: number
  ): void {
    this.httpRequestDurationSeconds.observe(
      {
        method: method.toUpperCase(),
        route,
        status_code: String(statusCode),
      },
      durationSeconds
    );
  }

  public async refreshQueueDepth(): Promise<void> {
    const counts = await JobDispatcher.getQueueMetrics();
    const states: QueueDepthState[] = ['waiting', 'active', 'delayed', 'failed', 'dlq'];
    for (const state of states) {
      this.webhookQueueDepth.set({ state }, counts[state]);
    }
  }

  public async getMetrics(): Promise<string> {
    await this.refreshQueueDepth();
    return this.register.metrics();
  }

  public getContentType(): string {
    return this.register.contentType;
  }
}

export const metricsService = new MetricsService();
