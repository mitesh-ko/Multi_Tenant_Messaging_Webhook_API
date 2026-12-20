import { ForbiddenError, NotFoundError } from '#errors/index.js';
import { decodeCursor, encodeCursor } from '#shared/utils/cursor.js';
import { DateUtil } from '#shared/utils/date.util.js';
import { generateUlid } from '#shared/utils/ulid.js';
import type { PageInfo } from '#shared/utils/api-response.js';
import { MessagesRepository, messagesRepository } from './messages.repository.js';
import type {
  ConversationMessagesQueryDto,
  CreateMessageDto,
  MessageDto,
  MessageRecord,
} from './messages.schema.js';

const toIsoOrNull = (value: Date | string | null): string | null => {
  if (!value) {
    return null;
  }
  return DateUtil.toUTCISOString(value);
};

export const toMessageDto = (record: MessageRecord): MessageDto => ({
  id: record.id,
  tenantId: record.tenant_id,
  conversationId: record.conversation_id,
  to: record.to_number,
  text: record.body,
  status: record.status,
  createdAt: toIsoOrNull(record.created_at)!,
  sentAt: toIsoOrNull(record.sent_at),
  deliveredAt: toIsoOrNull(record.delivered_at),
  readAt: toIsoOrNull(record.read_at),
  failedAt: toIsoOrNull(record.failed_at),
  updatedAt: toIsoOrNull(record.updated_at)!,
  version: record.version,
});

export interface ConversationMessagesResult {
  messages: MessageDto[];
  pageInfo: PageInfo;
}

export class MessagesService {
  constructor(private readonly repository: MessagesRepository = messagesRepository) {}

  public async createMessage(
    authenticatedTenantId: string,
    dto: CreateMessageDto
  ): Promise<MessageDto> {
    if (dto.tenantId !== authenticatedTenantId) {
      throw new ForbiddenError(
        'Body tenantId does not match authenticated x-tenant-id header',
        'TENANT_MISMATCH'
      );
    }

    const record = await this.repository.insert({
      id: generateUlid(),
      tenant_id: authenticatedTenantId,
      conversation_id: dto.conversationId,
      to_number: dto.to,
      body: dto.text,
      status: 'QUEUED',
      version: 1,
    });

    return toMessageDto(record);
  }

  public async getMessageById(tenantId: string, messageId: string): Promise<MessageDto> {
    const record = await this.repository.findByIdForTenant(tenantId, messageId);
    if (!record) {
      throw new NotFoundError(`Message '${messageId}' was not found`);
    }
    return toMessageDto(record);
  }

  public async listConversationMessages(
    tenantId: string,
    conversationId: string,
    query: ConversationMessagesQueryDto
  ): Promise<ConversationMessagesResult> {
    const decodedCursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    const rows = await this.repository.listConversationMessages(
      tenantId,
      conversationId,
      query.limit,
      decodedCursor
    );

    // Return 404 when initial page is empty so cross-tenant or unknown conversations never leak existence
    if (!decodedCursor && rows.length === 0) {
      throw new NotFoundError(`Conversation '${conversationId}' was not found`);
    }

    const hasMore = rows.length > query.limit;
    const items = hasMore ? rows.slice(0, query.limit) : rows;
    const lastItem = items[items.length - 1];

    const nextCursor =
      hasMore && lastItem
        ? encodeCursor({
          createdAt: toIsoOrNull(lastItem.created_at)!,
          id: lastItem.id,
        })
        : null;

    return {
      messages: items.map(toMessageDto),
      pageInfo: {
        nextCursor,
        hasMore,
      },
    };
  }
}

export const messagesService = new MessagesService();
