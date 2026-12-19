import http from 'http';
import { env } from '#config/env.config.js';
import { Database } from '#config/database.config.js';
import { RedisManager } from '#config/redis.config.js';
import { logger } from '#config/logger.config.js';
import { metricsService } from '#modules/metrics/metrics.service.js';
import { JobDispatcher, JobWorker } from '#shared/jobs/index.js';

const startWorkerMetricsServer = (): http.Server | null => {
  if (env.WORKER_METRICS_PORT <= 0) {
    return null;
  }

  const server = http.createServer((req, res) => {
    const path = req.url?.split('?')[0];

    if (req.method === 'GET' && path === '/metrics') {
      void metricsService
        .getMetrics()
        .then((metricsOutput) => {
          res.writeHead(200, { 'Content-Type': metricsService.getContentType() });
          res.end(metricsOutput);
        })
        .catch((err: unknown) => {
          logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            'Failed to collect worker Prometheus metrics'
          );
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', message: 'Failed to collect metrics' }));
        });
      return;
    }

    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'not_found' }));
  });

  server.listen(env.WORKER_METRICS_PORT, env.HOST, () => {
    logger.info(
      { port: env.WORKER_METRICS_PORT, host: env.HOST },
      'Worker metrics & health HTTP server listening'
    );
  });

  return server;
};

const closeMetricsServer = async (server: http.Server | null): Promise<void> => {
  if (!server || !server.listening) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
    server.closeIdleConnections?.();
  });
};

const startWorker = async (): Promise<void> => {
  try {
    await Database.connect();
    await RedisManager.connect();
    await JobWorker.start();
    const metricsServer = startWorkerMetricsServer();

    logger.info('Background worker process started');

    let isShuttingDown = false;
    const gracefulShutdown = async (signal: string): Promise<void> => {
      if (isShuttingDown) {
        return;
      }
      isShuttingDown = true;
      logger.info({ signal }, 'Worker graceful shutdown initiated...');

      const forceShutdownTimer = setTimeout(() => {
        logger.error('Worker graceful shutdown timed out. Forcing exit.');
        process.exit(1);
      }, 10000);

      try {
        await closeMetricsServer(metricsServer);
        await JobWorker.stop();
        await JobDispatcher.close();
        await Database.disconnect();
        await RedisManager.disconnect();
        clearTimeout(forceShutdownTimer);
        logger.info('Worker resources cleaned up. Exiting cleanly.');
        process.exit(0);
      } catch (error) {
        logger.error({ error }, 'Error during worker teardown');
        clearTimeout(forceShutdownTimer);
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

    process.on('uncaughtException', (err: Error) => {
      logger.fatal({ err: { message: err.message, stack: err.stack } }, 'Worker Uncaught Exception!');
      process.exit(1);
    });

    process.on('unhandledRejection', (reason: unknown) => {
      logger.fatal({ reason }, 'Worker Unhandled Promise Rejection!');
      process.exit(1);
    });
  } catch (error) {
    logger.fatal({ error }, 'Failed to start worker process');
    process.exit(1);
  }
};

void startWorker();
