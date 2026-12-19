/**
 * Notification list backed by PostgreSQL. Push delivery stays in the realtime service.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import knexFactory from 'knex';
import knexConfig from '../../../knexfile.js';
import { assertJwtSecret } from '../../../lib/secretChecks.mjs';

const port = Number(process.env.NOTIFICATION_PORT || 3006);
const secret = process.env.JWT_SECRET;
assertJwtSecret(secret);
const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);
const app = express();
app.use(express.json({ limit: '100kb' }));

function userId(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    req.userId = decoded.userId || decoded.sub;
    if (!req.userId) throw new Error('missing subject');
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired access token', code: 'AUTH' });
  }
}

app.get('/health', (_req, res) => {
  res.json({ service: 'notifications', status: 'healthy' });
});

app.get('/', userId, async (req, res, next) => {
  try {
    const rows = await db('notifications').where({ user_id: req.userId }).orderBy('created_at', 'desc').limit(50);
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

app.post('/:id/read', userId, async (req, res, next) => {
  try {
    const updated = await db('notifications').where({ id: req.params.id, user_id: req.userId }).update({ read: true });
    if (!updated) {
      res.status(404).json({ success: false, error: 'Notification not found', code: 'NOT_FOUND' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error('Notification service error', { message: error.message });
  res.status(500).json({ success: false, error: 'Notification service failed', code: 'SERVER_ERROR' });
});

const server = app.listen(port, () => {
  console.log(`Notification service listening on ${port}`);
});
const shutdown = () => {
  server.close(() => db.destroy().finally(() => process.exit(0)));
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
