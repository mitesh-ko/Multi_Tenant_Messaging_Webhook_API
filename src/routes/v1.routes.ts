import { Router } from 'express';
import messagesRoutes from '#modules/messages/messages.route.js';
import webhooksRoutes from '#modules/webhooks/webhooks.route.js';

const router = Router();

router.use('/', messagesRoutes);
router.use('/', webhooksRoutes);

export default router;
