import type { Knex } from 'knex';
import { pathToFileURL } from 'url';
import { Database } from '#config/database.config.js';
import { logger } from '#config/logger.config.js';
import * as createMessagesMigration from './migrations/202612190001_create_messages.js';
import * as createWebhookEventsMigration from './migrations/202612190002_create_webhook_events.js';

interface MigrationEntry {
  name: string;
  migration: Knex.Migration;
}

const MIGRATIONS: MigrationEntry[] = [
  { name: '202612190001_create_messages', migration: createMessagesMigration },
  { name: '202612190002_create_webhook_events', migration: createWebhookEventsMigration },
];

class StaticMigrationSource implements Knex.MigrationSource<MigrationEntry> {
  public async getMigrations(): Promise<MigrationEntry[]> {
    return MIGRATIONS;
  }

  public getMigrationName(entry: MigrationEntry): string {
    return entry.name;
  }

  public async getMigration(entry: MigrationEntry): Promise<Knex.Migration> {
    return entry.migration;
  }
}

export const runMigrations = async (knexInstance?: Knex): Promise<[number, string[]]> => {
  const db = knexInstance ?? Database.getKnex();
  return db.migrate.latest({
    migrationSource: new StaticMigrationSource(),
  });
};

export const rollbackMigrations = async (knexInstance?: Knex): Promise<[number, string[]]> => {
  const db = knexInstance ?? Database.getKnex();
  return db.migrate.rollback({
    migrationSource: new StaticMigrationSource(),
  });
};

const main = async (): Promise<void> => {
  const isRollback = process.argv.includes('--rollback');
  const db = Database.getKnex();

  try {
    if (isRollback) {
      const [batchNo, log] = await rollbackMigrations(db);
      logger.info({ batchNo, rolledBack: log }, 'Database migrations rolled back');
    } else {
      const [batchNo, log] = await runMigrations(db);
      logger.info({ batchNo, applied: log }, 'Database migrations applied');
    }
  } finally {
    await Database.disconnect();
  }
};

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((error) => {
    logger.error({ error }, 'Database migration failed');
    process.exit(1);
  });
}
