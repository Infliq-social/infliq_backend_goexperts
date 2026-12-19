/**
 * Direct messaging, safety and device tables for the realtime service.
 */
async function assertFree(knex, table) {
  if (await knex.schema.hasTable(table)) {
    throw new Error(`Table "${table}" already exists. Inspect it and migrate its data manually instead of overwriting it.`);
  }
}

exports.up = async (knex) => {
  for (const table of ['conversations', 'conversation_members', 'messages', 'user_blocks', 'reports', 'devices']) {
    await assertFree(knex, table);
  }

  if (!(await knex.schema.hasColumn('users', 'message_privacy'))) {
    await knex.schema.alterTable('users', (table) => {
      table.string('message_privacy').notNullable().defaultTo('everyone');
    });
    await knex.raw(`ALTER TABLE users ADD CONSTRAINT users_message_privacy_check
      CHECK (message_privacy IN ('everyone', 'following', 'nobody'))`);
  }

  await knex.schema.createTable('conversations', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('type').notNullable().defaultTo('direct');
    table.string('direct_key').unique();
    table.uuid('created_by').references('id').inTable('users').onDelete('SET NULL');
    table.bigInteger('last_seq').notNullable().defaultTo(0);
    table.timestamp('last_message_at', { useTz: true });
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`ALTER TABLE conversations ADD CONSTRAINT conversations_type_check CHECK (type IN ('direct'))`);

  await knex.schema.createTable('conversation_members', (table) => {
    table.uuid('conversation_id').notNullable().references('id').inTable('conversations').onDelete('CASCADE');
    table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.bigInteger('last_delivered_seq').notNullable().defaultTo(0);
    table.bigInteger('last_read_seq').notNullable().defaultTo(0);
    table.bigInteger('cleared_before_seq').notNullable().defaultTo(0);
    table.timestamp('muted_until', { useTz: true });
    table.timestamp('hidden_at', { useTz: true });
    table.timestamp('joined_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.primary(['conversation_id', 'user_id']);
    table.index(['user_id']);
  });

  await knex.schema.createTable('messages', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('conversation_id').notNullable().references('id').inTable('conversations').onDelete('CASCADE');
    table.bigInteger('seq').notNullable();
    table.uuid('sender_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('client_message_id').notNullable();
    table.string('kind').notNullable();
    table.text('body');
    table.jsonb('media');
    table.uuid('reply_to_id').references('id').inTable('messages').onDelete('SET NULL');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('deleted_at', { useTz: true });
    table.unique(['sender_id', 'client_message_id']);
    table.unique(['conversation_id', 'seq']);
  });
  await knex.raw(`ALTER TABLE messages ADD CONSTRAINT messages_kind_check
    CHECK (kind IN ('text', 'image', 'video', 'audio', 'system', 'call'))`);
  await knex.raw(`ALTER TABLE messages ADD CONSTRAINT messages_body_length_check
    CHECK (body IS NULL OR char_length(body) <= 4000)`);
  await knex.raw('CREATE INDEX messages_conversation_seq_desc ON messages (conversation_id, seq DESC)');

  await knex.schema.createTable('user_blocks', (table) => {
    table.uuid('blocker_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('blocked_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.primary(['blocker_id', 'blocked_id']);
    table.index(['blocked_id']);
  });
  await knex.raw('ALTER TABLE user_blocks ADD CONSTRAINT user_blocks_not_self CHECK (blocker_id <> blocked_id)');

  await knex.schema.createTable('reports', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('reporter_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.string('target_type').notNullable();
    table.uuid('target_id').notNullable();
    table.uuid('reported_user_id').references('id').inTable('users').onDelete('SET NULL');
    table.string('reason').notNullable();
    table.text('details');
    table.string('status').notNullable().defaultTo('open');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('reviewed_at', { useTz: true });
    table.uuid('reviewed_by').references('id').inTable('users').onDelete('SET NULL');
    table.index(['status', 'created_at']);
    table.index(['reported_user_id']);
  });
  await knex.raw(`ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
    CHECK (target_type IN ('user', 'message', 'call'))`);
  await knex.raw(`ALTER TABLE reports ADD CONSTRAINT reports_reason_check
    CHECK (reason IN ('spam', 'harassment', 'hate', 'nudity', 'violence', 'scam', 'self_harm', 'other'))`);
  await knex.raw(`ALTER TABLE reports ADD CONSTRAINT reports_status_check
    CHECK (status IN ('open', 'reviewing', 'actioned', 'dismissed'))`);
  await knex.raw('ALTER TABLE reports ADD CONSTRAINT reports_details_length CHECK (details IS NULL OR char_length(details) <= 1000)');

  await knex.schema.createTable('devices', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.string('device_id', 128).notNullable();
    table.string('platform').notNullable();
    table.text('expo_push_token');
    table.text('voip_token');
    table.text('fcm_token');
    table.string('app_version', 32);
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('last_seen_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('revoked_at', { useTz: true });
    table.unique(['user_id', 'device_id']);
    table.index(['expo_push_token']);
    table.index(['voip_token']);
    table.index(['fcm_token']);
  });
  await knex.raw(`ALTER TABLE devices ADD CONSTRAINT devices_platform_check CHECK (platform IN ('ios', 'android', 'web'))`);
};

exports.down = async (knex) => {
  for (const table of ['devices', 'reports', 'user_blocks', 'messages', 'conversation_members', 'conversations']) {
    await knex.schema.dropTableIfExists(table);
  }
  if (await knex.schema.hasColumn('users', 'message_privacy')) {
    await knex.schema.alterTable('users', (table) => table.dropColumn('message_privacy'));
  }
};
