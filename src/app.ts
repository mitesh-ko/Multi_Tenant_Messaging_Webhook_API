import express, { Application, Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import hpp from 'hpp';
import { env } from '#config/env.config.js';
import { corsOptions } from '#config/cors.config.js';
import { requestIdMiddleware } from '#middlewares/request-id.middleware.js';
import { requestLoggerMiddleware } from '#middlewares/request-logger.middleware.js';
import { errorHandler } from '#middlewares/error.middleware.js';
import { NotFoundError } from '#errors/index.js';
import apiRouter from '#src/routes/index.js';
import healthRoutes from '#modules/health/health.route.js';
import metricsRoutes from '#modules/metrics/metrics.route.js';
import { metricsService } from '#modules/metrics/metrics.service.js';
import { serveOpenApiYaml, serveStoplightUi } from '#src/docs/stoplight.js';

export const createApp = (): Application => {
  const app = express();

  // 1. Trust Reverse Proxy (Cloudflare, AWS ALB, Nginx, Docker)
  app.set('trust proxy', 1);

  // 2. Security HTTP Headers
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com', 'blob:'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com', 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https:', 'data:', 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: ["'self'", 'https:', 'data:', 'http://localhost:*'],
          workerSrc: ["'self'", 'blob:'],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  // 3. Cross-Origin Resource Sharing (CORS)
  app.use(cors(corsOptions));

  // 4. Request Correlation ID Tracking
  app.use(requestIdMiddleware);

  // 5. Structured HTTP Request Logging
  app.use(requestLoggerMiddleware);

  // 6. Body Parsers with Controlled Limits (prevents memory exhaustion DoS)
  app.use(express.json({ limit: env.BODY_LIMIT }));
  app.use(express.urlencoded({ extended: true, limit: env.BODY_LIMIT }));

  // 7. Prevent HTTP Parameter Pollution attacks (?id=1&id=2)
  app.use(hpp());

  // 8. HTTP Request Duration Metrics
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
      const baseUrl =
        req.baseUrl || (typeof res.locals.baseUrl === 'string' ? res.locals.baseUrl : '');
      const rawRoutePath = req.route?.path;
      const routePath =
        rawRoutePath && rawRoutePath !== '*'
          ? Array.isArray(rawRoutePath)
            ? `${baseUrl}${String(rawRoutePath[0])}`
            : `${baseUrl}${String(rawRoutePath)}`
          : 'unmatched';
      metricsService.observeHttpDuration(req.method, routePath, res.statusCode, durationSeconds);
    });
    next();
  });

  // 9. Interactive API Documentation (Stoplight Elements)
  app.get(['/openapi.yaml', '/api-docs/openapi.yaml'], serveOpenApiYaml);
  app.get(['/api-docs', '/api-docs/*', '/docs'], serveStoplightUi);

  // 10. Root-Level Health Checks & Prometheus Metrics
  app.use('/', healthRoutes);
  app.use('/', metricsRoutes);

  // 11. Mount Modular API Routes (/api/v1/...)
  app.use('/api', apiRouter);

  // 12. 404 Handler for Unhandled Routes
  app.all('*', (req: Request, _res: Response, next: NextFunction) => {
    next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
  });

  // 13. Centralized Global Error Handler
  app.use(errorHandler);

  return app;
};
