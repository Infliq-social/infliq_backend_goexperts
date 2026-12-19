/**
 * Live-stream control API. Stores streams, comments and reactions in PostgreSQL
 * and viewer counts in Redis. It does not relay audio or video.
 * Playback returns 501 until a media relay is configured.
 *
 * Run: node services/live/src/server.mjs
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import knexFactory from 'knex';
import IORedis from 'ioredis';
import knexConfig from '../../../knexfile.js';
import { assertJwtSecret } from '../../../lib/secretChecks.mjs';

const port = Number(process.env.LIVE_PORT || 3022);
const secret = process.env.JWT_SECRET;
assertJwtSecret(secret);

const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);
const redis = new IORedis({
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: 2,
});

const app = express();
app.use(express.json({ limit: '100kb' }));

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ success: false, error: 'Access token required', code: 'TOKEN_REQUIRED' });
    return;
  }
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (typeof decoded !== 'string' && decoded.type === 'refresh') {
      res.status(401).json({ success: false, error: 'Refresh tokens cannot access this route', code: 'INVALID_TOKEN' });
      return;
    }
    req.userId = typeof decoded === 'string' ? '' : (decoded.userId || decoded.sub);
    if (!req.userId) throw new Error('missing subject');
    next();
  } catch (error) {
    if (res.headersSent) return;
    res.status(401).json({ success: false, error: 'Invalid or expired access token', code: 'INVALID_TOKEN' });
  }
}

app.get('/health', async (_req, res) => {
  try {
    await db.raw('select 1');
    const pong = await redis.ping();
    res.json({ success: true, postgres: true, redis: pong === 'PONG', mediaRelay: false });
  } catch (error) {
    res.status(503).json({ success: false, error: error.message });
  }
});

app.post('/streams', auth, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ success: false, error: 'Title is required', code: 'MISSING_TITLE' });
    return;
  }
  const [stream] = await db('live_streams').insert({ host_id: req.userId, title, status: 'created' }).returning('*');
  res.status(201).json({ success: true, stream, playback: null });
});

app.post('/streams/:id/start', auth, async (req, res) => {
  const updated = await db('live_streams')
    .where({ id: req.params.id, host_id: req.userId })
    .update({ status: 'live', started_at: db.fn.now() })
    .returning('*');
  if (!updated.length) {
    res.status(404).json({ success: false, error: 'Stream not found', code: 'NOT_FOUND' });
    return;
  }
  res.json({ success: true, stream: updated[0] });
});

app.post('/streams/:id/join', auth, async (req, res) => {
  const stream = await db('live_streams').where({ id: req.params.id }).first();
  if (!stream || stream.status !== 'live') {
    res.status(404).json({ success: false, error: 'Stream is not live', code: 'NOT_LIVE' });
    return;
  }
  const viewers = await redis.incr(`live:viewers:${stream.id}`);
  await redis.expire(`live:viewers:${stream.id}`, 60 * 60 * 6);
  await db('live_streams').where({ id: stream.id }).update({ viewer_count: viewers });
  await db('live_stream_events').insert({ stream_id: stream.id, user_id: req.userId, kind: 'join' });
  res.json({ success: true, viewerCount: viewers, playback: null });
});

app.post('/streams/:id/comments', auth, async (req, res) => {
  const body = String(req.body?.body || '').trim();
  if (!body) {
    res.status(400).json({ success: false, error: 'Comment is required', code: 'MISSING_BODY' });
    return;
  }
  const [event] = await db('live_stream_events')
    .insert({ stream_id: req.params.id, user_id: req.userId, kind: 'comment', body })
    .returning('*');
  res.status(201).json({ success: true, event });
});

app.post('/streams/:id/reactions', auth, async (req, res) => {
  const body = String(req.body?.reaction || '').trim().slice(0, 32);
  if (!body) {
    res.status(400).json({ success: false, error: 'Reaction is required', code: 'MISSING_REACTION' });
    return;
  }
  const [event] = await db('live_stream_events')
    .insert({ stream_id: req.params.id, user_id: req.userId, kind: 'reaction', body })
    .returning('*');
  res.status(201).json({ success: true, event });
});

app.get('/streams/:id', auth, async (req, res) => {
  const stream = await db('live_streams').where({ id: req.params.id }).first();
  if (!stream) {
    res.status(404).json({ success: false, error: 'Stream not found', code: 'NOT_FOUND' });
    return;
  }
  const events = await db('live_stream_events').where({ stream_id: stream.id }).orderBy('created_at', 'asc').limit(100);
  const viewers = Number(await redis.get(`live:viewers:${stream.id}`)) || stream.viewer_count;
  res.json({ success: true, stream: { ...stream, viewer_count: viewers }, events });
});

app.post('/streams/:id/end', auth, async (req, res) => {
  const updated = await db('live_streams')
    .where({ id: req.params.id, host_id: req.userId })
    .update({ status: 'ended', ended_at: db.fn.now() })
    .returning('*');
  if (!updated.length) {
    res.status(404).json({ success: false, error: 'Stream not found', code: 'NOT_FOUND' });
    return;
  }
  await redis.del(`live:viewers:${updated[0].id}`);
  res.json({ success: true, stream: updated[0] });
});

app.get('/streams/:id/playback', auth, (_req, res) => {
  res.status(501).json({
    success: false,
    error: 'No live media relay is configured. Signaling and stream records do not carry audio or video.',
    code: 'LIVE_MEDIA_NOT_CONFIGURED',
  });
});

app.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ service: 'live', port, mediaRelay: false }));
});
