import knex, { Knex } from 'knex';
import { env } from './env.config.js';
import { logger } from './logger.config.js';

export const createKnexConfig = (connectionOverride?: string): Knex.Config => {
  const connection = connectionOverride ?? env.DATABASE_URL ?? {
    host: env.POSTGRES_HOST,
    port: env.POSTGRES_PORT,
    database: env.POSTGRES_DB,
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
  };

  return {
    client: 'pg',
    connection,
    pool: {
      min: env.POSTGRES_POOL_MIN,
      max: env.POSTGRES_POOL_MAX,
      acquireTimeoutMillis: 10000,
    },
    migrations: {
      tableName: 'knex_migrations',
    },
  };
};

export class Database {
  private static instance: Knex | null = null;

  public static getKnex(): Knex {
    if (!this.instance) {
      this.instance = knex(createKnexConfig());
    }
    return this.instance;
  }

  public static async connect(connectionOverride?: string): Promise<Knex> {
    if (connectionOverride && this.instance) {
      await this.disconnect();
    }

    if (!this.instance) {
      this.instance = knex(createKnexConfig(connectionOverride));
    }

    try {
      await this.instance.raw('SELECT 1');
      logger.info('PostgreSQL connected successfully');
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.warn(
        { err: errMsg },
        'Initial PostgreSQL connection failed. Ensure PostgreSQL is running (e.g. `docker compose up -d postgres`).'
      );

      if (env.NODE_ENV === 'production') {
        throw error;
      }
    }

    return this.instance;
  }

  public static async disconnect(): Promise<void> {
    if (!this.instance) {
      return;
    }

    try {
      await this.instance.destroy();
      this.instance = null;
      logger.info('PostgreSQL connection pool closed gracefully');
    } catch (error) {
      logger.error({ error }, 'Error while closing PostgreSQL connection pool');
    }
  }

  public static async isHealthy(): Promise<boolean> {
    if (!this.instance) {
      return false;
    }

    try {
      await this.instance.raw('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}
