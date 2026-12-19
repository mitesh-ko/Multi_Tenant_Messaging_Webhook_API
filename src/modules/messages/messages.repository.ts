import type { Knex } from 'knex';
import { Database } from '#config/database.config.js';
import type { CursorPayload } from '#shared/utils/cursor.js';
import type { MessageRecord, MessageStatus } from './messages.schema.js';

export interface InsertMessageInput {
  id: string;
  tenant_id: string;
  conversation_id: string;
  to_number: string;
  body: string;
  status: MessageStatus;
  version: number;
}

export class MessagesRepository {
  private get db(): Knex {
    return Database.getKnex();
  }

  public async insert(input: InsertMessageInput, trx?: Knex.Transaction): Promise<MessageRecord> {
    const conn = trx ?? this.db;
    const [created] = await conn<MessageRecord>('messages').insert(input).returning('*');
    return created;
  }

  public async findById(
    messageId: string,
    trx?: Knex.Transaction
  ): Promise<MessageRecord | null> {
    const conn = trx ?? this.db;
    const row = await conn<MessageRecord>('messages').where({ id: messageId }).first();
    return row ?? null;
  }

  public async findByIdForTenant(
    tenantId: string,
    messageId: string,
    trx?: Knex.Transaction
  ): Promise<MessageRecord | null> {
    const conn = trx ?? this.db;
    const row = await conn<MessageRecord>('messages')
      .where({ tenant_id: tenantId, id: messageId })
      .first();
    return row ?? null;
  }

  public async listConversationMessages(
    tenantId: string,
    conversationId: string,
    limit: number,
    cursor?: CursorPayload
  ): Promise<MessageRecord[]> {
    const query = this.db<MessageRecord>('messages')
      .where({ tenant_id: tenantId, conversation_id: conversationId });

    if (cursor) {
      query.andWhereRaw('(created_at, id) > (?, ?)', [cursor.createdAt, cursor.id]);
    }

    return query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(limit + 1);
  }
}

export const messagesRepository = new MessagesRepository();
