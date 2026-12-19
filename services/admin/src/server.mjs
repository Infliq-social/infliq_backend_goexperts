/**
 * Super-admin API. A user can sign in here only when users.role is admin or superadmin.
 * No default admin account is created.
 */
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import knexFactory from 'knex';
import knexConfig from '../../../knexfile.js';
import { assertJwtSecret } from '../../../lib/secretChecks.mjs';

const port = Number(process.env.ADMIN_PORT || 3021);
const secret = process.env.JWT_SECRET;
assertJwtSecret(secret);
const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);
const app = express();
app.use(express.json({ limit: '100kb' }));

const attempts = new Map();

function admin(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (decoded.role !== 'admin' && decoded.role !== 'superadmin') throw new Error('role');
    req.adminId = decoded.userId;
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Admin authentication required', code: 'AUTH' });
  }
}

app.get('/health', (_req, res) => {
  res.json({ service: 'admin', status: 'healthy' });
});

app.post('/login', async (req, res, next) => {
  try {
    const key = String(req.ip || 'unknown');
    const now = Date.now();
    const bucket = attempts.get(key) || { start: now, count: 0 };
    if (now - bucket.start > 15 * 60 * 1000) {
      bucket.start = now;
      bucket.count = 0;
    }
    bucket.count += 1;
    attempts.set(key, bucket);
    if (bucket.count > 10) {
      res.status(429).json({ success: false, error: 'Too many admin login attempts', code: 'RATE_LIMIT' });
      return;
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const user = await db('users').whereRaw('lower(email) = ?', [email]).first();
    const role = user?.role;
    const matches = user && await bcrypt.compare(password, user.password_hash);
    if (!matches || (role !== 'admin' && role !== 'superadmin')) {
      res.status(401).json({ success: false, error: 'Admin credentials were not accepted', code: 'AUTH' });
      return;
    }
    const accessToken = jwt.sign(
      { userId: user.id, role, type: 'access' },
      secret,
      { expiresIn: '30m', algorithm: 'HS256' },
    );
    res.json({ accessToken, user: { id: user.id, email: user.email, role } });
  } catch (error) {
    next(error);
  }
});

app.get('/users', admin, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 80);
    let query = db('users').select('id', 'username', 'name', 'email', 'role', 'badge', 'account_status', 'is_verified', 'created_at').orderBy('created_at', 'desc').limit(50);
    if (q) query = query.whereILike('username', `%${q.replace(/[%_]/g, '')}%`);
    res.json(await query);
  } catch (error) {
    next(error);
  }
});

app.post('/users/:id/verification', admin, async (req, res, next) => {
  try {
    const badge = req.body?.badge ?? null;
    const allowed = [null, 'blue', 'purple', 'gold'];
    if (!allowed.includes(badge)) {
      res.status(400).json({ success: false, error: 'Badge must be blue, purple, gold, or null', code: 'INVALID_BADGE' });
      return;
    }
    const updated = await db('users').where({ id: req.params.id }).update({
      badge,
      is_verified: Boolean(badge),
      updated_at: new Date(),
    });
    if (!updated) {
      res.status(404).json({ success: false, error: 'User not found', code: 'NOT_FOUND' });
      return;
    }
    res.json({ success: true, badge });
  } catch (error) {
    next(error);
  }
});

app.post('/users/:id/status', admin, async (req, res, next) => {
  try {
    const status = String(req.body?.status || '');
    if (!['active', 'suspended', 'banned', 'deactivated'].includes(status)) {
      res.status(400).json({ success: false, error: 'Unsupported account status', code: 'INVALID_STATUS' });
      return;
    }
    const updated = await db('users').where({ id: req.params.id }).update({ account_status: status, updated_at: new Date() });
    if (!updated) {
      res.status(404).json({ success: false, error: 'User not found', code: 'NOT_FOUND' });
      return;
    }
    res.json({ success: true, status });
  } catch (error) {
    next(error);
  }
});

app.get('/reports', admin, async (_req, res, next) => {
  try {
    const rows = await db('reports').orderBy('created_at', 'desc').limit(100);
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

app.post('/reports/:id', admin, async (req, res, next) => {
  try {
    const status = String(req.body?.status || '');
    if (!['open', 'reviewing', 'actioned', 'dismissed'].includes(status)) {
      res.status(400).json({ success: false, error: 'Unsupported report status', code: 'INVALID_STATUS' });
      return;
    }
    const updated = await db('reports').where({ id: req.params.id }).update({
      status,
      reviewed_at: new Date(),
      reviewed_by: req.adminId,
    });
    if (!updated) {
      res.status(404).json({ success: false, error: 'Report not found', code: 'NOT_FOUND' });
      return;
    }
    res.json({ success: true, status });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error('Admin service error', { message: error.message });
  res.status(500).json({ success: false, error: 'Admin request failed', code: 'SERVER_ERROR' });
});

const server = app.listen(port, () => {
  console.log(`Admin service listening on ${port}`);
});
process.once('SIGTERM', () => server.close(() => db.destroy().finally(() => process.exit(0))));
process.once('SIGINT', () => server.close(() => db.destroy().finally(() => process.exit(0))));
