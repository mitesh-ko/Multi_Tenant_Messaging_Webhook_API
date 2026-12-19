import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('webhook_events', (table) => {
    table.bigIncrements('id').primary();
    table.string('event_id', 128).notNullable().unique('uq_webhook_events_event_id');
    table
      .string('message_id', 26)
      .notNullable()
      .references('id')
      .inTable('messages')
      .onDelete('CASCADE');
    table.string('status', 20).notNullable();
    table.timestamp('occurred_at', { useTz: true }).notNullable();
    table.timestamp('received_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.string('payload_hash', 64).notNullable();
    table.string('state', 20).notNullable().defaultTo('PENDING');
    table.string('result', 40).nullable();
    table.integer('attempts').notNullable().defaultTo(0);
    table.text('last_error').nullable();
    table.timestamp('processed_at', { useTz: true }).nullable();

    table.index(['state', 'received_at'], 'idx_webhook_events_state_received_at');
    table.index(['message_id'], 'idx_webhook_events_message_id');
  });

  await knex.raw(`  
    ALTER TABLE webhook_events
    ADD CONSTRAINT chk_webhook_events_status
    CHECK (status IN ('SENT', 'DELIVERED', 'READ', 'FAILED'))
  `);

  await knex.raw(`
    ALTER TABLE webhook_events
    ADD CONSTRAINT chk_webhook_events_state
    CHECK (state IN ('PENDING', 'PROCESSING', 'PROCESSED', 'DEAD'))
  `);

  await knex.raw(`
    ALTER TABLE webhook_events
    ADD CONSTRAINT chk_webhook_events_result
    CHECK (result IS NULL OR result IN ('APPLIED', 'IGNORED_STALE', 'IGNORED_INVALID_TRANSITION'))
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('webhook_events');
}
