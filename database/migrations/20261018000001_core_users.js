/**
 * Core identity tables used by the auth service. Created only when missing so an
 * existing database is never altered or overwritten. Requires PostgreSQL 13+ (built-in gen_random_uuid).
 */
exports.up = async (knex) => {
  if (!(await knex.schema.hasTable('users'))) {
    await knex.schema.createTable('users', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('username').unique().notNullable();
      table.string('email').unique().notNullable();
      table.string('password_hash').notNullable();
      table.string('name').notNullable();
      table.string('avatar').nullable();
      table.text('bio').nullable();
      table.integer('followers_count').defaultTo(0);
      table.integer('following_count').defaultTo(0);
      table.boolean('is_verified').defaultTo(false);
      table.boolean('is_online').defaultTo(false);
      table.string('location').nullable();
      table.string('website').nullable();
      table.timestamp('last_seen', { useTz: true }).nullable();
      table.string('phone_number').nullable();
      table.date('date_of_birth').nullable();
      table.boolean('is_private').defaultTo(false);
      table.boolean('push_notifications').defaultTo(true);
      table.boolean('email_notifications').defaultTo(true);
      table.boolean('sms_notifications').defaultTo(false);
      table.boolean('two_factor_enabled').defaultTo(false);
      table.string('account_status').notNullable().defaultTo('active');
      table.timestamps(true, true);
      table.index(['account_status']);
    });
  }

  if (!(await knex.schema.hasTable('follows'))) {
    await knex.schema.createTable('follows', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('follower_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('following_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.timestamps(true, true);
      table.unique(['follower_id', 'following_id']);
      table.index(['following_id']);
    });
  }

  if (!(await knex.schema.hasTable('refresh_tokens'))) {
    await knex.schema.createTable('refresh_tokens', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
      table.text('token').notNullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.string('device_info').nullable();
      table.timestamps(true, true);
      table.index(['user_id']);
    });
  }
};

// Never drop identity tables on rollback; they may predate this migration.
exports.down = async () => {};
