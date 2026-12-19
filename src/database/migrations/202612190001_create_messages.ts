import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('messages', (table) => {
    table.string('id', 26).primary();
    table.string('tenant_id', 128).notNullable();
    table.string('conversation_id', 128).notNullable();
    table.string('to_number', 32).notNullable();
    table.text('body').notNullable();
    table.string('status', 20).notNullable().defaultTo('QUEUED');
    table.specificType('created_at', 'TIMESTAMPTZ(3)').notNullable().defaultTo(knex.fn.now());
    table.specificType('sent_at', 'TIMESTAMPTZ(3)').nullable();
    table.specificType('delivered_at', 'TIMESTAMPTZ(3)').nullable();
    table.specificType('read_at', 'TIMESTAMPTZ(3)').nullable();
    table.specificType('failed_at', 'TIMESTAMPTZ(3)').nullable();
    table.specificType('updated_at', 'TIMESTAMPTZ(3)').notNullable().defaultTo(knex.fn.now());
    table.integer('version').notNullable().defaultTo(1);

    table.index(['tenant_id', 'conversation_id', 'created_at', 'id'], 'idx_messages_tenant_conv_created_id');
    table.index(['tenant_id', 'id'], 'idx_messages_tenant_id');
  });

  await knex.raw(`
    ALTER TABLE messages
    ADD CONSTRAINT chk_messages_status
    CHECK (status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'))
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('messages');
}
