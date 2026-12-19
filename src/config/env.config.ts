import dotenv from 'dotenv';
import { z } from 'zod';

if (process.env.NODE_ENV !== 'test') {
  dotenv.config();
}

// Enforce UTC timezone globally across the entire Node.js runtime process
process.env.TZ = process.env.TZ || 'UTC';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  TZ: z.string().default('UTC'),
  PORT: z.coerce.number().default(4000),

  HOST: z.string().default('0.0.0.0'),
  APP_NAME: z.string().default('messaging-webhook-api'),
  API_PREFIX: z.string().default('/api/v1'),

  // CORS - can be JSON array or comma separated
  CORS_ORIGIN: z.string().default('["http://localhost:3000","http://127.0.0.1:3000","http://localhost:5173"]'),
  BODY_LIMIT: z.string().trim().min(1).default('1mb'),
  API_RATE_LIMIT_CAPACITY: z.coerce.number().int().min(1).default(60),
  API_RATE_LIMIT_REFILL_PER_SEC: z.coerce.number().positive().default(10),
  WEBHOOK_RATE_LIMIT_CAPACITY: z.coerce.number().int().min(1).default(120),
  WEBHOOK_RATE_LIMIT_REFILL_PER_SEC: z.coerce.number().positive().default(20),

  // PostgreSQL
  DATABASE_URL: z.string().optional(),
  POSTGRES_HOST: z.string().default('localhost'),
  POSTGRES_PORT: z.coerce.number().default(5432),
  POSTGRES_DB: z.string().default('messaging_api'),
  POSTGRES_USER: z.string().default('postgres'),
  POSTGRES_PASSWORD: z.string().default('postgres'),
  POSTGRES_POOL_MIN: z.coerce.number().int().min(0).default(2),
  POSTGRES_POOL_MAX: z.coerce.number().int().min(1).default(10),

  // Webhook security & worker tuning
  WEBHOOK_SECRET: z.string().optional().default(''),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  WEBHOOK_BACKOFF_MS: z.coerce.number().int().min(10).default(1000),
  WEBHOOK_SWEEPER_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
  WEBHOOK_SWEEPER_MIN_AGE_MS: z.coerce.number().int().min(0).default(5000),

  // Background worker mode inside API process (keep false when running standalone worker)
  RUN_EMBEDDED_WORKER: z
    .string()
    .transform((val) => val === 'true')
    .default('false'),
  WORKER_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(9091),

  // Redis
  REDIS_ENABLED: z
    .string()
    .transform((val) => val === 'true')
    .default('false'),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  REDIS_DB: z.coerce.number().default(0),

  // Logging
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

const parseEnv = () => {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('❌ Invalid environment variables configuration:');
    console.error(JSON.stringify(result.error.format(), null, 2));
    process.exit(1);
  }
  return result.data;
};

export const env = parseEnv();
export type EnvConfig = z.infer<typeof envSchema>;
