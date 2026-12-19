import knex from 'knex';
import { DatabaseConfig } from './types';

export const createDatabaseConnection = (config: DatabaseConfig) => {
  return knex({
    client: 'pg',
    connection: {
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.username,
      password: config.password,
      ssl: config.ssl ? { rejectUnauthorized: false } : false,
    },
    pool: {
      min: config.pool?.min || 2,
      max: config.pool?.max || 10,
      acquireTimeoutMillis: 30000,
      createTimeoutMillis: 30000,
      destroyTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      reapIntervalMillis: 1000,
      createRetryIntervalMillis: 100,
    },
    migrations: {
      directory: './migrations',
      tableName: 'knex_migrations',
    },
    seeds: {
      directory: './seeds',
    },
  });
};

// Database schema definitions
export const createTables = async (db: knex.Knex) => {
  // Users table
  await db.schema.createTable('users', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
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
    table.timestamp('last_seen').nullable();
    table.string('phone_number').nullable();
    table.date('date_of_birth').nullable();
    table.enum('gender', ['male', 'female', 'other', 'prefer-not-to-say']).nullable();
    table.string('nationality').nullable();
    table.string('occupation').nullable();
    table.string('education').nullable();
    table.enum('relationship_status', ['single', 'in-relationship', 'married', 'divorced', 'widowed', 'prefer-not-to-say']).nullable();
    table.boolean('is_private').defaultTo(false);
    table.boolean('show_email').defaultTo(false);
    table.boolean('show_phone_number').defaultTo(false);
    table.boolean('show_date_of_birth').defaultTo(false);
    table.boolean('show_location').defaultTo(false);
    table.boolean('push_notifications').defaultTo(true);
    table.boolean('email_notifications').defaultTo(true);
    table.boolean('sms_notifications').defaultTo(false);
    table.boolean('two_factor_enabled').defaultTo(false);
    table.enum('account_status', ['active', 'suspended', 'deleted']).defaultTo('active');
    table.decimal('latitude', 10, 8).nullable();
    table.decimal('longitude', 11, 8).nullable();
    table.timestamps(true, true);
    
    table.index(['username']);
    table.index(['email']);
    table.index(['is_online']);
    table.index(['account_status']);
    table.index(['created_at']);
  });

  // Posts table
  await db.schema.createTable('posts', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.text('caption').notNullable();
    table.json('media').nullable(); // Array of media objects
    table.integer('likes_count').defaultTo(0);
    table.integer('comments_count').defaultTo(0);
    table.integer('shares_count').defaultTo(0);
    table.integer('views_count').defaultTo(0);
    table.decimal('latitude', 10, 8).nullable();
    table.decimal('longitude', 11, 8).nullable();
    table.string('location').nullable();
    table.json('tagged_users').nullable(); // Array of user IDs
    table.json('hashtags').nullable(); // Array of hashtags
    table.string('category').defaultTo('general');
    table.boolean('is_reel').defaultTo(false);
    table.integer('duration').nullable(); // For videos/reels
    table.string('filter').defaultTo('original');
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['created_at']);
    table.index(['category']);
    table.index(['is_reel']);
    table.index(['likes_count']);
    table.index(['views_count']);
  });

  // Comments table
  await db.schema.createTable('comments', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('post_id').references('id').inTable('posts').onDelete('CASCADE');
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.text('text').notNullable();
    table.uuid('parent_id').nullable(); // For replies
    table.integer('likes_count').defaultTo(0);
    table.timestamps(true, true);
    
    table.index(['post_id']);
    table.index(['user_id']);
    table.index(['parent_id']);
    table.index(['created_at']);
  });

  // Likes table
  await db.schema.createTable('likes', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.uuid('post_id').references('id').inTable('posts').onDelete('CASCADE');
    table.timestamps(true, true);
    
    table.unique(['user_id', 'post_id']);
    table.index(['post_id']);
    table.index(['user_id']);
  });

  // Follows table
  await db.schema.createTable('follows', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('follower_id').references('id').inTable('users').onDelete('CASCADE');
    table.uuid('following_id').references('id').inTable('users').onDelete('CASCADE');
    table.timestamps(true, true);
    
    table.unique(['follower_id', 'following_id']);
    table.index(['follower_id']);
    table.index(['following_id']);
  });

  // Stories table
  await db.schema.createTable('stories', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.json('media').notNullable(); // Media object
    table.text('caption').nullable();
    table.timestamp('expires_at').notNullable();
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['expires_at']);
    table.index(['created_at']);
  });

  // Story views table
  await db.schema.createTable('story_views', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('story_id').references('id').inTable('stories').onDelete('CASCADE');
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.timestamps(true, true);
    
    table.unique(['story_id', 'user_id']);
    table.index(['story_id']);
    table.index(['user_id']);
  });

  // Chats table
  await db.schema.createTable('chats', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.enum('type', ['direct', 'group']).notNullable();
    table.string('name').nullable(); // For group chats
    table.string('avatar').nullable(); // For group chats
    table.uuid('last_message_id').nullable();
    table.timestamps(true, true);
    
    table.index(['type']);
    table.index(['created_at']);
  });

  // Chat participants table
  await db.schema.createTable('chat_participants', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('chat_id').references('id').inTable('chats').onDelete('CASCADE');
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.timestamp('joined_at').defaultTo(db.fn.now());
    table.timestamp('last_read_at').nullable();
    table.timestamps(true, true);
    
    table.unique(['chat_id', 'user_id']);
    table.index(['chat_id']);
    table.index(['user_id']);
  });

  // Messages table
  await db.schema.createTable('messages', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('chat_id').references('id').inTable('chats').onDelete('CASCADE');
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.text('text').nullable();
    table.json('media').nullable(); // Media object
    table.uuid('reply_to_id').nullable(); // Reply to another message
    table.timestamps(true, true);
    
    table.index(['chat_id']);
    table.index(['user_id']);
    table.index(['created_at']);
  });

  // Notifications table
  await db.schema.createTable('notifications', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.enum('type', ['like', 'comment', 'follow', 'mention', 'message', 'story_view']).notNullable();
    table.uuid('from_user_id').references('id').inTable('users').onDelete('CASCADE');
    table.text('content').notNullable();
    table.enum('target_type', ['post', 'story', 'profile', 'comment']).nullable();
    table.uuid('target_id').nullable();
    table.string('post_image').nullable();
    table.boolean('is_read').defaultTo(false);
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['is_read']);
    table.index(['created_at']);
  });

  // Products table (Marketplace)
  await db.schema.createTable('products', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('seller_id').references('id').inTable('users').onDelete('CASCADE');
    table.string('name').notNullable();
    table.text('description').notNullable();
    table.decimal('price', 10, 2).notNullable();
    table.json('images').notNullable(); // Array of image URLs
    table.string('category').notNullable();
    table.string('location').nullable();
    table.enum('condition', ['new', 'like-new', 'good', 'fair']).notNullable();
    table.json('tags').nullable(); // Array of tags
    table.boolean('is_available').defaultTo(true);
    table.timestamps(true, true);
    
    table.index(['seller_id']);
    table.index(['category']);
    table.index(['is_available']);
    table.index(['created_at']);
  });

  // Analytics table
  await db.schema.createTable('analytics', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.string('event').notNullable();
    table.json('properties').nullable();
    table.string('session_id').nullable();
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['event']);
    table.index(['created_at']);
  });

  // Post analytics table
  await db.schema.createTable('post_analytics', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('post_id').references('id').inTable('posts').onDelete('CASCADE');
    table.integer('views').defaultTo(0);
    table.integer('likes').defaultTo(0);
    table.integer('comments').defaultTo(0);
    table.integer('shares').defaultTo(0);
    table.integer('impressions').defaultTo(0);
    table.integer('reach').defaultTo(0);
    table.decimal('engagement', 5, 2).defaultTo(0);
    table.json('demographics').nullable();
    table.json('performance').nullable();
    table.timestamps(true, true);
    
    table.index(['post_id']);
    table.index(['created_at']);
  });

  // OTP table
  await db.schema.createTable('otps', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.string('phone_number').notNullable();
    table.string('code').notNullable();
    table.timestamp('expires_at').notNullable();
    table.integer('attempts').defaultTo(0);
    table.timestamps(true, true);
    
    table.index(['phone_number']);
    table.index(['expires_at']);
  });

  // Refresh tokens table
  await db.schema.createTable('refresh_tokens', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.string('token').notNullable();
    table.timestamp('expires_at').notNullable();
    table.string('device_info').nullable();
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['token']);
    table.index(['expires_at']);
  });

  // Sessions table
  await db.schema.createTable('sessions', (table) => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('user_id').references('id').inTable('users').onDelete('CASCADE');
    table.string('session_id').notNullable();
    table.json('data').nullable();
    table.timestamp('expires_at').notNullable();
    table.timestamps(true, true);
    
    table.index(['user_id']);
    table.index(['session_id']);
    table.index(['expires_at']);
  });
};

// Database indexes for performance
export const createIndexes = async (db: knex.Knex) => {
  // Composite indexes for common queries
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_user_created 
    ON posts(user_id, created_at DESC);
  `);
  
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_category_created 
    ON posts(category, created_at DESC);
  `);
  
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_read 
    ON notifications(user_id, is_read, created_at DESC);
  `);
  
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_chat_created 
    ON messages(chat_id, created_at DESC);
  `);
  
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_follows_follower_following 
    ON follows(follower_id, following_id);
  `);
  
  await db.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_likes_user_post 
    ON likes(user_id, post_id);
  `);
};

// Database cleanup functions
export const cleanupExpiredData = async (db: knex.Knex) => {
  // Clean up expired stories
  await db('stories').where('expires_at', '<', db.fn.now()).del();
  
  // Clean up expired OTPs
  await db('otps').where('expires_at', '<', db.fn.now()).del();
  
  // Clean up expired refresh tokens
  await db('refresh_tokens').where('expires_at', '<', db.fn.now()).del();
  
  // Clean up expired sessions
  await db('sessions').where('expires_at', '<', db.fn.now()).del();
};

// Database health check
export const checkDatabaseHealth = async (db: knex.Knex): Promise<boolean> => {
  try {
    await db.raw('SELECT 1');
    return true;
  } catch (error) {
    return false;
  }
};
