import { createRequire } from 'module';
import pino from 'pino';
import { env } from './env.config.js';

const require = createRequire(import.meta.url);

const getPrettyTransport = (): pino.TransportSingleOptions | undefined => {
  if (env.NODE_ENV !== 'development') {
    return undefined;
  }

  try {
    require.resolve('pino-pretty');
    return {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    };
  } catch {
    return undefined;
  }
};

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-webhook-secret"]',
      'req.body.text',
      'req.body.body',
      'req.body.to',
      '*.password',
      '*.secret',
      '*.webhookSecret',
      '*.text',
      '*.body',
      '*.to',
      '*.toNumber',
      '*.to_number',
    ],
    censor: '[REDACTED]',
  },
  transport: getPrettyTransport(),
  base: {
    service: env.APP_NAME,
    env: env.NODE_ENV,
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
