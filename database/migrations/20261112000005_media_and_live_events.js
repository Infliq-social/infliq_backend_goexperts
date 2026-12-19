/**
 * Media metadata and live-stream events.
 * Creates missing tables only. Does not drop or rewrite existing rows.
 */
exports.up = async (knex) => {
  if (!(await knex.schema.hasTable('media_objects'))) {
    await knex.schema.createTable('media_objects', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('owner_id').nullable().references('id').inTable('users').onDelete('SET NULL');
      table.string('kind').notNullable();
      table.string('status').notNullable().defaultTo('pending');
      table.string('bucket').nullable();
      table.text('object_key').notNullable();
      table.string('mime').nullable();
      table.bigInteger('size_bytes').nullable();
      table.text('error').nullable();
      table.timestamps(true, true);
      table.index(['owner_id', 'created_at']);
      table.index(['status']);
    });
    await knex.raw(`ALTER TABLE media_objects ADD CONSTRAINT media_objects_kind_check
      CHECK (kind IN ('image', 'video', 'story', 'avatar', 'cover', 'thumbnail'))`);
    await knex.raw(`ALTER TABLE media_objects ADD CONSTRAINT media_objects_status_check
      CHECK (status IN ('pending', 'stored', 'failed'))`);
  }

  if (await knex.schema.hasTable('live_streams') && !(await knex.schema.hasTable('live_stream_events'))) {
    await knex.schema.createTable('live_stream_events', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('stream_id').notNullable().references('id').inTable('live_streams').onDelete('CASCADE');
      table.uuid('user_id').nullable().references('id').inTable('users').onDelete('SET NULL');
      table.string('kind').notNullable();
      table.text('body').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['stream_id', 'created_at']);
    });
    await knex.raw(`ALTER TABLE live_stream_events ADD CONSTRAINT live_stream_events_kind_check
      CHECK (kind IN ('comment', 'reaction', 'join', 'leave'))`);
  }
};

exports.down = async () => {};
