import { Request, Response } from 'express';
import { HttpStatus } from '#constants/http-status.js';
import { ApiResponse } from '#shared/utils/api-response.js';
import { MessagesService, messagesService } from './messages.service.js';
import type {
  ConversationMessagesQueryDto,
  ConversationParamsDto,
  CreateMessageDto,
  MessageIdParamDto,
} from './messages.schema.js';

export class MessagesController {
  constructor(private readonly service: MessagesService = messagesService) {}

  public createMessage = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.tenantId!;
    const body = req.body as CreateMessageDto;
    const message = await this.service.createMessage(tenantId, body);
    ApiResponse.created(res, 'Message queued successfully', message);
  };

  public getMessageById = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.tenantId!;
    const { messageId } = req.params as MessageIdParamDto;
    const message = await this.service.getMessageById(tenantId, messageId);
    ApiResponse.success(res, 'Message retrieved successfully', message);
  };

  public listConversationMessages = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.tenantId!;
    const { conversationId } = req.params as ConversationParamsDto;
    const query = req.query as unknown as ConversationMessagesQueryDto;
    const result = await this.service.listConversationMessages(tenantId, conversationId, query);

    ApiResponse.success(
      res,
      'Conversation messages retrieved successfully',
      result.messages,
      HttpStatus.OK,
      {
        nextCursor: result.pageInfo.nextCursor,
        hasMore: result.pageInfo.hasMore,
      }
    );
  };
}

export const messagesController = new MessagesController();
