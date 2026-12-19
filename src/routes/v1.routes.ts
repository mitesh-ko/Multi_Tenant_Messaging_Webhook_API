import { Router, Request, Response, NextFunction } from 'express';
import messagesRoutes from '#modules/messages/messages.route.js';
import webhooksRoutes from '#modules/webhooks/webhooks.route.js';

const router = Router();

// Preserve mounted baseUrl ('/api/v1') for metrics after Express exits subrouter on errors
router.use((req: Request, res: Response, next: NextFunction) => {
  res.locals.baseUrl = req.baseUrl;
  next();
});

router.use('/', messagesRoutes);
router.use('/', webhooksRoutes);

export default router;
