import type { Knex } from 'knex';
import { Database } from '#config/database.config.js';
import { DateUtil } from '#shared/utils/date.util.js';
import type { MessageRecord, MessageStatus } from '#modules/messages/messages.schema.js';
import type { WebhookEventStatus, WebhookTransitionResult } from './transitions.js';
import type { WebhookEventRecord } from './webhooks.schema.js';

export interface InsertWebhookEventInput {
  event_id: string;
  message_id: string;
  status: WebhookEventStatus;
  occurred_at: Date;
  payload_hash: string;
}

const STATUS_TIMESTAMP_COLUMN: Record<WebhookEventStatus, string> = {
  SENT: 'sent_at',
  DELIVERED: 'delivered_at',
  READ: 'read_at',
  FAILED: 'failed_at',
};

export class WebhooksRepository {
  private get db(): Knex {
    return Database.getKnex();
  }

  public async withTransaction<T>(fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  public async insertInboxEvent(
    input: InsertWebhookEventInput,
    trx?: Knex.Transaction
  ): Promise<WebhookEventRecord | null> {
    const conn = trx ?? this.db;
    const rows = await conn<WebhookEventRecord>('webhook_events')
      .insert({
        ...input,
        state: 'PENDING',
        attempts: 0,
      })
      .onConflict('event_id')
      .ignore()
      .returning('*');

    return rows[0] ?? null;
  }

  public async findByEventId(
    eventId: string,
    trx?: Knex.Transaction
  ): Promise<WebhookEventRecord | null> {
    const conn = trx ?? this.db;
    const row = await conn<WebhookEventRecord>('webhook_events')
      .where({ event_id: eventId })
      .first();
    return row ?? null;
  }

  public async findByEventIdForUpdate(
    eventId: string,
    trx: Knex.Transaction
  ): Promise<WebhookEventRecord | null> {
    const row = await trx<WebhookEventRecord>('webhook_events')
      .where({ event_id: eventId })
      .forUpdate()
      .first();
    return row ?? null;
  }

  public async findMessageForUpdate(
    messageId: string,
    trx: Knex.Transaction
  ): Promise<MessageRecord | null> {
    const row = await trx<MessageRecord>('messages')
      .where({ id: messageId })
      .forUpdate()
      .first();
    return row ?? null;
  }

  public async updateMessageOnTransition(
    params: {
      messageId: string;
      expectedVersion: number;
      nextStatus: MessageStatus;
      eventStatus: WebhookEventStatus;
      occurredAt: Date;
      updateStatus: boolean;
      backfillTimestamp: boolean;
    },
    trx: Knex.Transaction
  ): Promise<number> {
    const tsColumn = STATUS_TIMESTAMP_COLUMN[params.eventStatus];

    if (!params.updateStatus && !params.backfillTimestamp) {
      return 0;
    }

    const updateFields: Record<string, unknown> = {
      [tsColumn]: trx.raw('COALESCE(??, ?)', [tsColumn, params.occurredAt]),
    };

    if (params.updateStatus) {
      updateFields.status = params.nextStatus;
      updateFields.version = params.expectedVersion + 1;
      updateFields.updated_at = trx.fn.now();

      return trx('messages')
        .where({ id: params.messageId, version: params.expectedVersion })
        .update(updateFields);
    }

    // Stale progressive event: backfill NULL timestamp once without changing status or version
    return trx('messages')
      .where({ id: params.messageId })
      .whereNull(tsColumn)
      .update({
        [tsColumn]: params.occurredAt,
      });
  }

  public async markEventProcessed(
    params: {
      eventId: string;
      result: WebhookTransitionResult;
      attempts: number;
    },
    trx: Knex.Transaction
  ): Promise<void> {
    await trx('webhook_events')
      .where({ event_id: params.eventId })
      .update({
        state: 'PROCESSED',
        result: params.result,
        attempts: params.attempts,
        last_error: null,
        processed_at: trx.fn.now(),
      });
  }

  public async recordEventFailure(params: {
    eventId: string;
    errorMessage: string;
    isDead: boolean;
  }): Promise<void> {
    await this.db('webhook_events')
      .where({ event_id: params.eventId })
      .whereNot({ state: 'PROCESSED' })
      .update({
        state: params.isDead ? 'DEAD' : 'PENDING',
        attempts: this.db.raw('attempts + 1'),
        last_error: params.errorMessage.slice(0, 2000),
      });
  }

  public async findStuckPendingEvents(
    minAgeMs: number,
    limit = 100
  ): Promise<WebhookEventRecord[]> {
    const cutoff = DateUtil.toDate(DateUtil.toTimestamp() - minAgeMs);
    return this.db<WebhookEventRecord>('webhook_events')
      .where({ state: 'PENDING' })
      .andWhere('received_at', '<=', cutoff)
      .orderBy('received_at', 'asc')
      .limit(limit);
  }
}

export const webhooksRepository = new WebhooksRepository();
