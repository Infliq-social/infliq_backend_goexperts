/**
 * User, post and hashtag search against PostgreSQL.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import knexFactory from 'knex';
import knexConfig from '../../../knexfile.js';
import { assertJwtSecret } from '../../../lib/secretChecks.mjs';

const port = Number(process.env.SEARCH_PORT || 3007);
const secret = process.env.JWT_SECRET;
assertJwtSecret(secret);
const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);
const app = express();

function userId(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    jwt.verify(token, secret, { algorithms: ['HS256'] });
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired access token', code: 'AUTH' });
  }
}

app.get('/health', (_req, res) => {
  res.json({ service: 'search', status: 'healthy' });
});

app.get('/', userId, async (req, res, next) => {
  try {
    const needle = String(req.query.q || req.query.query || '').trim().slice(0, 80);
    if (needle.length < 1) {
      res.json({ users: [], posts: [], hashtags: [] });
      return;
    }
    const like = `%${needle.replace(/[%_]/g, '')}%`;
    const users = await db('users')
      .where('account_status', 'active')
      .andWhere((builder) => builder.whereILike('username', like).orWhereILike('name', like))
      .select('id', 'username', 'name', 'avatar', 'is_verified')
      .limit(20);
    const posts = await db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('users.account_status', 'active')
      .andWhere((builder) => builder.whereILike('posts.caption', like).orWhereILike('users.username', like))
      .select('posts.id', 'posts.caption', 'posts.created_at', 'users.username', 'users.name')
      .orderBy('posts.created_at', 'desc')
      .limit(20);
    let hashtags = [];
    if (await db.schema.hasTable('hashtags')) {
      hashtags = await db('hashtags').whereILike('tag', like).orderBy('uses', 'desc').limit(25);
    }
    res.json({
      users: users.map((user) => ({ ...user, isVerified: user.is_verified })),
      posts,
      hashtags,
    });
  } catch (error) {
    next(error);
  }
});

app.get('/explore', userId, async (_req, res, next) => {
  try {
    const posts = await db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('users.account_status', 'active')
      .orderBy('posts.likes_count', 'desc')
      .limit(30)
      .select('posts.id', 'posts.caption', 'posts.likes_count', 'users.username');
    res.json({ posts });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error('Search service error', { message: error.message });
  res.status(500).json({ success: false, error: 'Search failed', code: 'SERVER_ERROR' });
});

const server = app.listen(port, () => {
  console.log(`Search service listening on ${port}`);
});
process.once('SIGTERM', () => server.close(() => db.destroy().finally(() => process.exit(0))));
process.once('SIGINT', () => server.close(() => db.destroy().finally(() => process.exit(0))));
