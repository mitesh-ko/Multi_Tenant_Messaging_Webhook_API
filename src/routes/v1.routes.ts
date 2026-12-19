import { Router } from 'express';
import messagesRoutes from '#modules/messages/messages.route.js';

const router = Router();

router.use('/', messagesRoutes);

export default router;
