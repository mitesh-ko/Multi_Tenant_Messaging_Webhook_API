import { CorsOptions } from 'cors';
import { env } from '#config/env.config.js';

const parseAllowedOrigins = (originsInput: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(originsInput);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    return originsInput
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    `http://localhost:${env.PORT}`,
    `http://127.0.0.1:${env.PORT}`,
  ];
};

const allowedOrigins = parseAllowedOrigins(env.CORS_ORIGIN).filter((origin) => origin !== '*');

if (!allowedOrigins.includes(`http://localhost:${env.PORT}`)) {
  allowedOrigins.push(`http://localhost:${env.PORT}`);
}
if (!allowedOrigins.includes(`http://127.0.0.1:${env.PORT}`)) {
  allowedOrigins.push(`http://127.0.0.1:${env.PORT}`);
}

export const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (Postman, curl, server-to-server)
    if (!origin) {
      callback(null, true);
      return;
    }

    if (allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }

    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'X-Request-Id',
    'X-Tenant-Id',
    'X-Webhook-Secret',
  ],
  exposedHeaders: ['Content-Range', 'X-Content-Range', 'X-Request-Id'],
  maxAge: 86400,
};
