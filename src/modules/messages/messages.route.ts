import { Router } from 'express';
import { tenantMiddleware } from '#middlewares/tenant.middleware.js';
import { validate } from '#middlewares/validate.middleware.js';
import { asyncHandler } from '#shared/utils/async-handler.js';
import { messagesController } from './messages.controller.js';
import {
  ConversationMessagesQuerySchema,
  ConversationParamsSchema,
  CreateMessageBodySchema,
  MessageIdParamSchema,
} from './messages.schema.js';

const router = Router();

router.post(
  '/messages',
  tenantMiddleware,
  validate({ body: CreateMessageBodySchema }),
  asyncHandler(messagesController.createMessage)
);

router.get(
  '/messages/:messageId',
  tenantMiddleware,
  validate({ params: MessageIdParamSchema }),
  asyncHandler(messagesController.getMessageById)
);

router.get(
  '/conversations/:conversationId/messages',
  tenantMiddleware,
  validate({ params: ConversationParamsSchema, query: ConversationMessagesQuerySchema }),
  asyncHandler(messagesController.listConversationMessages)
);

export default router;
