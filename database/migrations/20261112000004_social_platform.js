/**
 * Social tables the auth, user, post and feed services already query.
 * Creates missing tables and columns only. Never drops existing data.
 */
exports.up = async (knex) => {
  const addColumn = async (tableName, column, build) => {
    if (await knex.schema.hasTable(tableName) && !(await knex.schema.hasColumn(tableName, column))) {
      await knex.schema.alterTable(tableName, (table) => build(table));
    }
  };

  await addColumn('users', 'role', (table) => table.string('role').notNullable().defaultTo('user'));
  await addColumn('users', 'badge', (table) => table.string('badge').nullable());
  await addColumn('users', 'email_verified', (table) => table.boolean('email_verified').notNullable().defaultTo(false));
  await addColumn('users', 'phone_verified', (table) => table.boolean('phone_verified').notNullable().defaultTo(false));
  await addColumn('users', 'cover_url', (table) => table.text('cover_url').nullable());
  await addColumn('users', 'deactivated_at', (table) => table.timestamp('deactivated_at', { useTz: true }).nullable());
  await addColumn('users', 'deleted_at', (table) => table.timestamp('deleted_at', { useTz: true }).nullable());
  await addColumn('users', 'two_factor_secret', (table) => table.text('two_factor_secret').nullable());
  await addColumn('users', 'gender', (table) => table.string('gender').nullable());
  await addColumn('users', 'nationality', (table) => table.string('nationality').nullable());
  await addColumn('users', 'occupation', (table) => table.string('occupation').nullable());
  await addColumn('users', 'education', (table) => table.string('education').nullable());
  await addColumn('users', 'relationship_status', (table) => table.string('relationship_status').nullable());
  await addColumn('users', 'show_email', (table) => table.boolean('show_email').notNullable().defaultTo(false));
  await addColumn('users', 'show_phone_number', (table) => table.boolean('show_phone_number').notNullable().defaultTo(false));
  await addColumn('users', 'show_date_of_birth', (table) => table.boolean('show_date_of_birth').notNullable().defaultTo(false));
  await addColumn('users', 'show_location', (table) => table.boolean('show_location').notNullable().defaultTo(false));

  if (!(await knex.schema.hasTable('posts'))) {
    await knex.schema.createTable('posts', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.text('caption').notNullable().defaultTo('');
      table.jsonb('media').nullable();
      table.string('location').nullable();
      table.string('category').notNullable().defaultTo('general');
      table.string('filter').nullable();
      table.boolean('is_reel').notNullable().defaultTo(false);
      table.jsonb('tagged_users').nullable();
      table.jsonb('hashtags').nullable();
      table.integer('likes_count').notNullable().defaultTo(0);
      table.integer('comments_count').notNullable().defaultTo(0);
      table.integer('shares_count').notNullable().defaultTo(0);
      table.integer('views_count').notNullable().defaultTo(0);
      table.timestamps(true, true);
      table.index(['user_id', 'created_at']);
      table.index(['created_at']);
      table.index(['is_reel', 'created_at']);
    });
  }

  if (!(await knex.schema.hasTable('likes'))) {
    await knex.schema.createTable('likes', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('post_id').notNullable().references('id').inTable('posts').onDelete('CASCADE');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.unique(['user_id', 'post_id']);
      table.index(['post_id']);
    });
  }

  if (!(await knex.schema.hasTable('comments'))) {
    await knex.schema.createTable('comments', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('post_id').notNullable().references('id').inTable('posts').onDelete('CASCADE');
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('parent_id').nullable().references('id').inTable('comments').onDelete('CASCADE');
      table.text('text').notNullable();
      table.timestamps(true, true);
      table.index(['post_id', 'created_at']);
    });
  }

  if (!(await knex.schema.hasTable('saved_posts'))) {
    await knex.schema.createTable('saved_posts', (table) => {
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('post_id').notNullable().references('id').inTable('posts').onDelete('CASCADE');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['user_id', 'post_id']);
    });
  }

  if (!(await knex.schema.hasTable('stories'))) {
    await knex.schema.createTable('stories', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.text('caption').nullable();
      table.jsonb('media').notNullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['user_id', 'expires_at']);
    });
  }

  if (!(await knex.schema.hasTable('story_views'))) {
    await knex.schema.createTable('story_views', (table) => {
      table.uuid('story_id').notNullable().references('id').inTable('stories').onDelete('CASCADE');
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.timestamp('viewed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['story_id', 'user_id']);
    });
  }

  if (!(await knex.schema.hasTable('follow_requests'))) {
    await knex.schema.createTable('follow_requests', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('requester_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('target_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('status').notNullable().defaultTo('pending');
      table.timestamps(true, true);
      table.unique(['requester_id', 'target_id']);
      table.index(['target_id', 'status']);
    });
  }

  if (!(await knex.schema.hasTable('notifications'))) {
    await knex.schema.createTable('notifications', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.uuid('actor_id').nullable().references('id').inTable('users').onDelete('SET NULL');
      table.string('type').notNullable();
      table.text('text').notNullable();
      table.uuid('post_id').nullable();
      table.boolean('read').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['user_id', 'created_at']);
    });
  }

  if (!(await knex.schema.hasTable('otps'))) {
    await knex.schema.createTable('otps', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('phone_number').nullable();
      table.string('email').nullable();
      table.string('code').notNullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['phone_number']);
      table.index(['email']);
    });
  }

  if (!(await knex.schema.hasTable('feed_preferences'))) {
    await knex.schema.createTable('feed_preferences', (table) => {
      table.uuid('user_id').primary().references('id').inTable('users').onDelete('CASCADE');
      table.jsonb('preferences').notNullable().defaultTo('{}');
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }

  if (!(await knex.schema.hasTable('products'))) {
    await knex.schema.createTable('products', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('seller_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('title').notNullable();
      table.text('description').nullable();
      table.jsonb('images').nullable();
      table.integer('price_cents').notNullable().defaultTo(0);
      table.timestamps(true, true);
    });
  }

  if (!(await knex.schema.hasTable('hashtags'))) {
    await knex.schema.createTable('hashtags', (table) => {
      table.string('tag').notNullable();
      table.string('country', 2).notNullable().defaultTo('');
      table.primary(['tag', 'country']);
      table.integer('uses').notNullable().defaultTo(0);
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['country', 'uses']);
    });
  }

  if (!(await knex.schema.hasTable('communities'))) {
    await knex.schema.createTable('communities', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('owner_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('name').notNullable();
      table.string('slug').notNullable().unique();
      table.text('description').nullable();
      table.timestamps(true, true);
    });
  }

  if (!(await knex.schema.hasTable('community_members'))) {
    await knex.schema.createTable('community_members', (table) => {
      table.uuid('community_id').notNullable().references('id').inTable('communities').onDelete('CASCADE');
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('role').notNullable().defaultTo('member');
      table.timestamp('joined_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['community_id', 'user_id']);
    });
  }

  if (!(await knex.schema.hasTable('live_streams'))) {
    await knex.schema.createTable('live_streams', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('host_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('title').notNullable();
      table.string('status').notNullable().defaultTo('created');
      table.integer('viewer_count').notNullable().defaultTo(0);
      table.timestamp('started_at', { useTz: true }).nullable();
      table.timestamp('ended_at', { useTz: true }).nullable();
      table.timestamps(true, true);
      table.index(['status', 'started_at']);
    });
  }

  if (!(await knex.schema.hasTable('scheduled_posts'))) {
    await knex.schema.createTable('scheduled_posts', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.jsonb('payload').notNullable();
      table.timestamp('publish_at', { useTz: true }).notNullable();
      table.string('status').notNullable().defaultTo('scheduled');
      table.uuid('post_id').nullable().references('id').inTable('posts').onDelete('SET NULL');
      table.timestamps(true, true);
      table.index(['status', 'publish_at']);
    });
  }

  if (!(await knex.schema.hasTable('focus_modes'))) {
    await knex.schema.createTable('focus_modes', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      table.string('mode').notNullable();
      table.timestamp('ends_at', { useTz: true }).nullable();
      table.boolean('allow_urgent').notNullable().defaultTo(true);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.index(['user_id']);
    });
  }

  if (await knex.schema.hasTable('reports')) {
    await knex.raw('ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check');
    await knex.raw(`ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
      CHECK (target_type IN ('user', 'message', 'call', 'post', 'story', 'comment', 'video', 'live'))`);
  }
};

exports.down = async () => {};
