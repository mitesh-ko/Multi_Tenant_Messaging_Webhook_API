import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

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
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(900000), // 15 mins
  RATE_LIMIT_MAX: z.coerce.number().default(100),

  // PostgreSQL
  DATABASE_URL: z.string().optional(),
  POSTGRES_HOST: z.string().default('localhost'),
  POSTGRES_PORT: z.coerce.number().default(5432),
  POSTGRES_DB: z.string().default('messaging_api'),
  POSTGRES_USER: z.string().default('postgres'),
  POSTGRES_PASSWORD: z.string().default('postgres'),
  POSTGRES_POOL_MIN: z.coerce.number().int().min(0).default(2),
  POSTGRES_POOL_MAX: z.coerce.number().int().min(1).default(10),

  // Webhook security (optional shared secret header)
  WEBHOOK_SECRET: z.string().optional().default(''),

  // Background worker mode inside API process (keep false when running standalone worker)
  RUN_EMBEDDED_WORKER: z
    .string()
    .transform((val) => val === 'true')
    .default('false'),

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
