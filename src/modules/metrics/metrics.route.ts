import { Router } from 'express';
import { asyncHandler } from '#shared/utils/async-handler.js';
import { metricsController } from './metrics.controller.js';

const router = Router();

router.get('/metrics', asyncHandler(metricsController.getMetrics));

export default router;
