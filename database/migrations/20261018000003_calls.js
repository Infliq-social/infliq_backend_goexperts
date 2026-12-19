/**
 * One-to-one call history. Live call state is held in Redis; this table is the record.
 */
exports.up = async (knex) => {
  if (await knex.schema.hasTable('calls')) {
    throw new Error('Table "calls" already exists. Inspect it and migrate its data manually instead of overwriting it.');
  }
  await knex.schema.createTable('calls', (table) => {
    table.uuid('id').primary();
    table.uuid('conversation_id').references('id').inTable('conversations').onDelete('SET NULL');
    table.uuid('caller_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('callee_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.string('media').notNullable();
    table.string('state').notNullable();
    table.string('end_reason');
    table.string('caller_device_id', 128);
    table.string('answered_device_id', 128);
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('answered_at', { useTz: true });
    table.timestamp('connected_at', { useTz: true });
    table.timestamp('ended_at', { useTz: true });
    table.integer('duration_s');
    table.index(['caller_id', 'created_at']);
    table.index(['callee_id', 'created_at']);
  });
  await knex.raw(`ALTER TABLE calls ADD CONSTRAINT calls_media_check CHECK (media IN ('audio', 'video'))`);
  await knex.raw(`ALTER TABLE calls ADD CONSTRAINT calls_state_check
    CHECK (state IN ('ringing', 'accepted', 'connected', 'ended'))`);
  await knex.raw(`ALTER TABLE calls ADD CONSTRAINT calls_end_reason_check
    CHECK (end_reason IS NULL OR end_reason IN ('completed', 'missed', 'rejected', 'busy', 'cancelled', 'timeout', 'failed'))`);
  await knex.raw('ALTER TABLE calls ADD CONSTRAINT calls_not_self CHECK (caller_id <> callee_id)');
};

exports.down = async (knex) => {
  await knex.schema.dropTableIfExists('calls');
};
