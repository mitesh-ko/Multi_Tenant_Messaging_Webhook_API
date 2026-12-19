import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('messages', (table) => {
    table.string('id', 26).primary();
    table.string('tenant_id', 128).notNullable();
    table.string('conversation_id', 128).notNullable();
    table.string('to_number', 32).notNullable();
    table.text('body').notNullable();
    table.string('status', 20).notNullable().defaultTo('QUEUED');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('sent_at', { useTz: true }).nullable();
    table.timestamp('delivered_at', { useTz: true }).nullable();
    table.timestamp('read_at', { useTz: true }).nullable();
    table.timestamp('failed_at', { useTz: true }).nullable();
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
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
