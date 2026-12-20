import { timingSafeEqual } from 'crypto';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';
import {
  ConflictError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
} from '#errors/index.js';
import { MessagesRepository, messagesRepository } from '#modules/messages/messages.repository.js';
import type { MessageStatus } from '#modules/messages/messages.schema.js';
import { MetricsService, metricsService } from '#modules/metrics/metrics.service.js';
import {
  JobDispatcher,
  registerCoreJobHandlers,
  WEBHOOK_EVENT_JOB_NAME,
} from '#shared/jobs/index.js';
import { computeWebhookPayloadHash } from '#shared/utils/hash.js';
import { DateUtil } from '#shared/utils/date.util.js';
import { evaluateTransition, type WebhookTransitionResult } from './transitions.js';
import { WebhooksRepository, webhooksRepository } from './webhooks.repository.js';
import type { ProviderWebhookDto, WebhookIngestResponseDto } from './webhooks.schema.js';

export interface WebhookIngestOutcome {
  statusCode: 200 | 202;
  message: string;
  data: WebhookIngestResponseDto;
}

interface ProcessedWebhookLogContext {
  eventId: string;
  messageId: string;
  tenantId: string;
  previousStatus: MessageStatus;
  nextStatus: MessageStatus;
  result: WebhookTransitionResult;
  correlationId?: string;
}

const isSecretMatch = (expected: string, provided: string): boolean => {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
};

export class WebhooksService {
  constructor(
    private readonly webhooksRepo: WebhooksRepository = webhooksRepository,
    private readonly messagesRepo: MessagesRepository = messagesRepository,
    private readonly metrics: MetricsService = metricsService
  ) {
    registerCoreJobHandlers();
  }

  public verifyWebhookSecret(providedSecret?: string): void {
    if (!env.WEBHOOK_SECRET) {
      return;
    }

    if (!providedSecret || !isSecretMatch(env.WEBHOOK_SECRET, providedSecret)) {
      this.metrics.recordWebhookReceived('invalid_secret');
      throw new ForbiddenError('Invalid webhook secret', 'INVALID_WEBHOOK_SECRET');
    }
  }

  public async ingestProviderWebhook(
    dto: ProviderWebhookDto,
    providedSecret?: string,
    correlationId?: string
  ): Promise<WebhookIngestOutcome> {
    this.verifyWebhookSecret(providedSecret);

    // 1. Verify referenced message exists (unknown message returns 404 and stores nothing)
    const message = await this.messagesRepo.findById(dto.messageId);
    if (!message) {
      this.metrics.recordWebhookReceived('unknown_message');
      throw new NotFoundError(`Message '${dto.messageId}' was not found`);
    }

    const payloadHash = computeWebhookPayloadHash(dto);

    // 2. Durable inbox insert (ON CONFLICT (event_id) DO NOTHING); commit is the ack point
    const inserted = await this.webhooksRepo.insertInboxEvent({
      event_id: dto.eventId,
      message_id: dto.messageId,
      status: dto.status,
      occurred_at: DateUtil.toDate(dto.occurredAt),
      payload_hash: payloadHash,
    });

    if (!inserted) {
      const existing = await this.webhooksRepo.findByEventId(dto.eventId);
      if (!existing) {
        throw new InternalServerError('Failed to retrieve existing webhook event');
      }

      if (existing.payload_hash !== payloadHash) {
        this.metrics.recordWebhookReceived('conflict');
        throw new ConflictError(
          `Event '${dto.eventId}' already exists with a different payload`,
          'WEBHOOK_PAYLOAD_CONFLICT'
        );
      }

      this.metrics.recordWebhookReceived('duplicate');
      return {
        statusCode: 200,
        message: 'Duplicate webhook event acknowledged',
        data: {
          eventId: existing.event_id,
          messageId: existing.message_id,
          status: existing.status,
          state: existing.state,
          result: existing.result,
          duplicate: true,
        },
      };
    }

    // 3. Enqueue BullMQ processing job; if Redis enqueue fails, sweeper recovers PENDING row
    try {
      await JobDispatcher.dispatch(
        WEBHOOK_EVENT_JOB_NAME,
        {
          eventId: inserted.event_id,
          ...(correlationId ? { correlationId } : {}),
        },
        {
          jobId: `webhook-${inserted.event_id}`,
          attempts: env.WEBHOOK_MAX_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: env.WEBHOOK_BACKOFF_MS,
          },
        }
      );
    } catch (error) {
      logger.warn(
        {
          eventId: inserted.event_id,
          messageId: inserted.message_id,
          tenantId: message.tenant_id,
          ...(correlationId ? { correlationId } : {}),
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to enqueue webhook job immediately; pending sweeper will recover it'
      );
    }

    this.metrics.recordWebhookReceived('accepted');
    return {
      statusCode: 202,
      message: 'Webhook event accepted for processing',
      data: {
        eventId: inserted.event_id,
        messageId: inserted.message_id,
        status: inserted.status,
        state: inserted.state,
        duplicate: false,
      },
    };
  }

  public async processWebhookEvent(
    eventId: string,
    context: { attempt: number; maxAttempts: number; correlationId?: string }
  ): Promise<void> {
    const startNs = process.hrtime.bigint();
    const correlationMeta = context.correlationId ? { correlationId: context.correlationId } : {};

    try {
      const processedContext =
        await this.webhooksRepo.withTransaction<ProcessedWebhookLogContext | null>(async (trx) => {
          const event = await this.webhooksRepo.findByEventIdForUpdate(eventId, trx);
          if (!event) {
            throw new NotFoundError(`Webhook event '${eventId}' was not found`);
          }

          // Idempotent worker check: skip already-processed events
          if (event.state === 'PROCESSED') {
            return null;
          }

          const message = await this.webhooksRepo.findMessageForUpdate(event.message_id, trx);
          if (!message) {
            throw new NotFoundError(`Message '${event.message_id}' was not found`);
          }

          const decision = evaluateTransition(message.status, event.status);

          const updatedRows = await this.webhooksRepo.updateMessageOnTransition(
            {
              messageId: message.id,
              expectedVersion: message.version,
              nextStatus: decision.nextStatus,
              eventStatus: event.status,
              occurredAt: DateUtil.toDate(event.occurred_at),
              updateStatus: decision.shouldUpdateMessageStatus,
              backfillTimestamp: decision.shouldBackfillTimestamp,
            },
            trx
          );

          if (decision.shouldUpdateMessageStatus && updatedRows !== 1) {
            throw new ConflictError(
              `Optimistic concurrency conflict while updating message '${message.id}'`,
              'CONCURRENCY_CONFLICT'
            );
          }

          await this.webhooksRepo.markEventProcessed(
            {
              eventId: event.event_id,
              result: decision.result,
              attempts: event.attempts + 1,
            },
            trx
          );

          return {
            eventId: event.event_id,
            messageId: message.id,
            tenantId: message.tenant_id,
            previousStatus: message.status,
            nextStatus: decision.nextStatus,
            result: decision.result,
            ...correlationMeta,
          };
        });

      if (processedContext) {
        logger.info(processedContext, 'Processed provider webhook event');
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
        this.metrics.recordWebhookProcessed(processedContext.result, durationSeconds);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isExhausted = context.attempt >= context.maxAttempts;
      this.metrics.recordWebhookFailed(isExhausted);

      try {
        await this.webhooksRepo.recordEventFailure({
          eventId,
          errorMessage,
          isDead: isExhausted,
        });
      } catch (recordErr) {
        logger.error(
          {
            eventId,
            ...correlationMeta,
            err: recordErr instanceof Error ? recordErr.message : String(recordErr),
          },
          'Failed to persist webhook event failure state'
        );
      }

      if (isExhausted) {
        try {
          await JobDispatcher.sendToDeadLetterQueue(WEBHOOK_EVENT_JOB_NAME, {
            eventId,
            error: errorMessage,
            attempts: context.attempt,
            ...correlationMeta,
          });
        } catch (dlqErr) {
          logger.error(
            {
              eventId,
              ...correlationMeta,
              err: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
            },
            'Failed to move exhausted webhook event to DLQ'
          );
        }
      }

      throw error;
    }
  }
}

export const webhooksService = new WebhooksService();
