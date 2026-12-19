import { Request, Response } from 'express';
import { HttpStatus } from '#constants/http-status.js';
import { MetricsService, metricsService } from './metrics.service.js';

export class MetricsController {
  constructor(private readonly service: MetricsService = metricsService) {}

  public getMetrics = async (_req: Request, res: Response): Promise<void> => {
    const metricsOutput = await this.service.getMetrics();
    res.setHeader('Content-Type', this.service.getContentType());
    res.status(HttpStatus.OK).send(metricsOutput);
  };
}

export const metricsController = new MetricsController();
