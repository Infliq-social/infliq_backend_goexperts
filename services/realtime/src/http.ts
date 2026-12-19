import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { bearerToken, normalizeDeviceId, signAccessToken, verifyAccessToken, type Principal } from './auth';
import { AppError, toAppError } from './errors';
import { LocalMediaStore, Media } from './media';
import type { Services } from './services';
import { turnCredentials } from './turn';
import * as v from './validation';

type Handler = (req: Request, res: Response) => Promise<unknown>;

const principalOf = (res: Response) => res.locals.principal as Principal;

function wrap(handler: Handler) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).then((body) => {
      if (res.headersSent) return;
      if (body === undefined) res.status(204).end();
      else res.json(body);
    }).catch(next);
  };
}

export function createHttp(s: Services) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
      s.metrics.http.observe({ route, status: String(res.statusCode) }, Number(process.hrtime.bigint() - started) / 1e9);
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/health', wrap(async () => {
    const [db, redis] = await Promise.all([
      s.db.raw('select 1').then(() => true, () => false),
      s.redis.ping().then(() => true, () => false),
    ]);
    if (!db || !redis) throw new AppError('UNAVAILABLE', 'Dependencies unavailable.', { db, redis });
    return { ok: true, db, redis };
  }));

  app.get('/metrics', wrap(async (req, res) => {
    const token = s.config.metricsToken;
    if (!token && s.config.env === 'production') throw new AppError('NOT_FOUND', 'Not found.');
    if (token && bearerToken(req) !== token) throw new AppError('UNAUTHENTICATED', 'Metrics token required.');
    res.setHeader('Content-Type', s.metrics.registry.contentType);
    res.send(await s.metrics.registry.metrics());
  }));

  const media = s.media.store;
  if (media instanceof LocalMediaStore) mountLocalMedia(app, media);

  app.use(express.json({ limit: '64kb' }));

  if (s.config.allowDevTokens) {
    app.post('/api/dev/login', wrap(async (req) => {
      await s.limiter.consume('devLogin', req.ip || 'unknown');
      const input = v.parse(v.devLogin, req.body);
      const [row] = await s.db('users')
        .insert({
          username: input.username,
          email: `${input.username}@dev.infliq.invalid`,
          password_hash: '!dev-login-no-password',
          name: input.name || input.username,
        })
        .onConflict('username')
        .merge({ updated_at: s.db.fn.now() })
        .returning(['id', 'username', 'name', 'avatar', 'is_verified']);
      const accessToken = signAccessToken(s.config.jwtSecret, { userId: row.id, username: row.username }, '12h');
      s.log.info('dev login', { userId: row.id });
      return { accessToken, user: { id: row.id, username: row.username, name: row.name, avatar: row.avatar ?? null, isVerified: !!row.is_verified } };
    }));
  }

  const api = express.Router();
  api.use((req, res, next) => {
    (async () => {
      const token = bearerToken(req);
      if (!token) throw new AppError('UNAUTHENTICATED', 'Sign in to continue.');
      const claims = verifyAccessToken(token, s.config.jwtSecret);
      const deviceId = normalizeDeviceId(req.headers['x-device-id']);
      if (!deviceId) throw new AppError('VALIDATION', 'X-Device-Id header is required.');
      res.locals.principal = { ...claims, deviceId } satisfies Principal;
      await s.limiter.consume('http', claims.userId);
    })().then(() => next(), next);
  });

  api.get('/messaging/settings', wrap(async (_req, res) => {
    const { userId } = principalOf(res);
    const user = await s.users.requireActive(userId);
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      avatar: user.avatar ?? null,
      isVerified: !!user.is_verified,
      messagePrivacy: user.message_privacy,
      unreadTotal: await s.messaging.unreadTotal(userId),
    };
  }));

  api.patch('/messaging/settings', wrap(async (req, res) => {
    const input = v.parse(v.settings, req.body);
    await s.db('users').where({ id: principalOf(res).userId }).update({ message_privacy: input.messagePrivacy });
    return { messagePrivacy: input.messagePrivacy };
  }));

  api.get('/contacts', wrap(async (req, res) => {
    const q = v.parse(v.contactsQuery, req.query);
    return { items: await s.users.search(principalOf(res).userId, q.q, q.limit) };
  }));

  api.get('/conversations', wrap(async (req, res) => {
    const q = v.parse(v.listQuery, req.query);
    return s.messaging.listConversations(principalOf(res).userId, q.limit, q.cursor);
  }));

  api.post('/conversations', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('conversationCreate', userId);
    const input = v.parse(v.createConversation, req.body);
    return s.messaging.getOrCreateDirect(userId, input.userId);
  }));

  api.get('/conversations/:id', wrap(async (req, res) => {
    const id = v.parse(v.uuid, req.params.id);
    return s.messaging.getConversation(principalOf(res).userId, id);
  }));

  api.delete('/conversations/:id', wrap(async (req, res) => {
    await s.messaging.hide(principalOf(res).userId, v.parse(v.uuid, req.params.id));
  }));

  api.put('/conversations/:id/mute', wrap(async (req, res) => {
    const input = v.parse(v.mute, req.body);
    return s.messaging.mute(principalOf(res).userId, v.parse(v.uuid, req.params.id), input.mutedUntil ? new Date(input.mutedUntil) : null);
  }));

  api.get('/conversations/:id/messages', wrap(async (req, res) => {
    const q = v.parse(v.listMessagesQuery, req.query);
    return s.messaging.listMessages(principalOf(res).userId, v.parse(v.uuid, req.params.id), q);
  }));

  api.post('/conversations/:id/messages', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('msgSend', userId);
    const body = v.parse(v.sendMessageBody, req.body);
    const input = v.parse(v.sendMessage, { ...body, conversationId: req.params.id });
    const result = await s.messaging.send(userId, input);
    res.status(result.duplicate ? 200 : 201);
    return result;
  }));

  for (const kind of ['read', 'delivered'] as const) {
    api.post(`/conversations/:id/${kind}`, wrap(async (req, res) => {
      const { userId } = principalOf(res);
      await s.limiter.consume('receipt', userId);
      const input = v.parse(v.receipt, { ...req.body, conversationId: req.params.id });
      return s.messaging.receipt(userId, input.conversationId, input.upToSeq, kind);
    }));
  }

  api.delete('/messages/:id', wrap(async (req, res) => {
    await s.messaging.unsend(principalOf(res).userId, v.parse(v.uuid, req.params.id));
  }));

  api.post('/chat-media/upload-url', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('mediaUpload', userId);
    const input = v.parse(v.uploadUrl, req.body);
    const members = await s.messaging.assertMember(input.conversationId, userId);
    const peer = s.messaging.peerOf(members, userId);
    if (peer && (await s.users.isBlockedEitherWay(userId, peer))) throw new AppError('BLOCKED', 'You can’t message this account.');
    return s.media.createUpload(input.conversationId, input.mime, input.size);
  }));

  api.get('/chat-media/url', wrap(async (req, res) => {
    const { key } = v.parse(v.mediaUrlQuery, req.query);
    const conversationId = Media.conversationOf(key);
    if (!conversationId) throw new AppError('NOT_FOUND', 'Media not found.');
    await s.messaging.assertMember(conversationId, principalOf(res).userId);
    const referenced = await s.db('messages').where({ conversation_id: conversationId }).whereNull('deleted_at').whereRaw("media->>'key' = ?", [key]).first('id');
    if (!referenced) throw new AppError('NOT_FOUND', 'Media not found.');
    const ttl = s.config.media.urlTtlSeconds;
    return { url: await media.presignGet(key, ttl), urlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  }));

  api.get('/blocks', wrap(async (_req, res) => ({ items: await s.safety.list(principalOf(res).userId) })));

  api.post('/blocks', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('block', userId);
    await s.safety.block(userId, v.parse(v.block, req.body).userId);
    return { blocked: true };
  }));

  api.delete('/blocks/:userId', wrap(async (req, res) => {
    await s.safety.unblock(principalOf(res).userId, v.parse(v.uuid, req.params.userId));
  }));

  api.post('/reports', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('report', userId);
    res.status(201);
    return s.safety.report(userId, v.parse(v.report, req.body));
  }));

  api.post('/devices', wrap(async (req, res) => {
    const { userId, deviceId } = principalOf(res);
    return s.devices.register(userId, deviceId, v.parse(v.device, req.body));
  }));

  api.delete('/devices/:deviceId', wrap(async (req, res) => {
    const { userId, deviceId } = principalOf(res);
    const target = req.params.deviceId === 'current' ? deviceId : normalizeDeviceId(req.params.deviceId);
    if (!target) throw new AppError('VALIDATION', 'Invalid device id.');
    await s.devices.revoke(userId, target);
  }));

  api.get('/presence', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    const { userIds } = v.parse(v.presenceQuery, req.query);
    const allowed = await s.messaging.sharesConversation(userId, userIds);
    return { items: await s.presence.status(allowed) };
  }));

  api.get('/calls', wrap(async (req, res) => {
    const q = v.parse(v.listQuery, req.query);
    return s.calls.history(principalOf(res).userId, q.limit, q.cursor);
  }));

  api.get('/calls/active', wrap(async (_req, res) => ({ call: await s.calls.activeCallFor(principalOf(res).userId) })));

  api.get('/calls/:id', wrap(async (req, res) => {
    const { userId } = principalOf(res);
    const id = v.parse(v.uuid, req.params.id);
    const live = await s.calls.snapshot(id);
    if (live && (live.callerId === userId || live.calleeId === userId)) return live;
    const row = await s.db('calls').where({ id }).andWhere((w) => w.where('caller_id', userId).orWhere('callee_id', userId)).first();
    if (!row) throw new AppError('NOT_FOUND', 'Call not found.');
    return {
      callId: row.id,
      conversationId: row.conversation_id,
      media: row.media,
      state: row.state,
      callerId: row.caller_id,
      calleeId: row.callee_id,
      endReason: row.end_reason,
      durationS: row.duration_s ?? 0,
    };
  }));

  api.get('/turn-credentials', wrap(async (_req, res) => {
    const { userId } = principalOf(res);
    await s.limiter.consume('turnCredentials', userId);
    if (!(await s.calls.activeCallFor(userId))) throw new AppError('FORBIDDEN', 'TURN credentials are only issued during a call.');
    return turnCredentials(s.config.turn, userId);
  }));

  app.use('/api', api);

  app.use((_req, _res, next) => next(new AppError('NOT_FOUND', 'Not found.')));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: any, req: Request, res: Response, _next: NextFunction) => {
    let appError: AppError;
    if (error?.type === 'entity.parse.failed') appError = new AppError('VALIDATION', 'Malformed JSON body.');
    else if (error?.type === 'entity.too.large') appError = new AppError('VALIDATION', 'Request body too large.');
    else appError = toAppError(error);
    if (appError.code === 'INTERNAL') s.log.error('http error', { path: req.path, error: error?.message, stack: error?.stack });
    if (appError.code === 'RATE_LIMITED' && appError.details?.retryAfterMs) {
      res.setHeader('Retry-After', String(Math.ceil(Number(appError.details.retryAfterMs) / 1000)));
    }
    res.status(appError.status).json({ error: { code: appError.code, message: appError.message, ...(appError.details ? { details: appError.details } : {}) } });
  });

  return app;
}

/** Development-only storage endpoints. Production uses presigned S3 URLs directly. */
function mountLocalMedia(app: express.Express, store: LocalMediaStore) {
  app.put('/api/chat-media/local/upload', wrap(async (req, res) => {
    const claims = store.verify(String(req.query.token || ''), 'put');
    const contentType = String(req.headers['content-type'] || '').split(';')[0]!.trim();
    if (contentType !== claims.mime) throw new AppError('VALIDATION', 'Content-Type does not match the upload ticket.');
    const expected = Number(claims.size);
    if (Number(req.headers['content-length']) !== expected) throw new AppError('VALIDATION', 'Content-Length does not match the upload ticket.');
    const target = store.filePath(claims.key);
    if (fs.existsSync(target)) throw new AppError('CONFLICT', 'This upload ticket was already used.');
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const partial = `${target}.${process.pid}.part`;
    await new Promise<void>((resolve, reject) => {
      let written = 0;
      const out = fs.createWriteStream(partial, { flags: 'wx' });
      req.on('data', (chunk: Buffer) => {
        written += chunk.length;
        if (written > expected) {
          req.unpipe(out);
          out.destroy();
          reject(new AppError('VALIDATION', 'Upload exceeds the declared size.'));
        }
      });
      req.on('aborted', () => reject(new AppError('VALIDATION', 'Upload aborted.')));
      out.on('error', reject);
      out.on('finish', () => (written === expected ? resolve() : reject(new AppError('VALIDATION', 'Upload size mismatch.'))));
      req.pipe(out);
    }).catch(async (error) => {
      await fs.promises.rm(partial, { force: true });
      throw error;
    });
    await fs.promises.writeFile(`${target}.meta.json`, JSON.stringify({ mime: claims.mime }));
    await fs.promises.rename(partial, target);
    res.status(200).json({ key: claims.key });
  }));

  app.get('/api/chat-media/local/file', wrap(async (req, res) => {
    const claims = store.verify(String(req.query.token || ''), 'get');
    const head = await store.head(claims.key);
    if (!head) throw new AppError('NOT_FOUND', 'Media not found.');
    await new Promise<void>((resolve, reject) => {
      res.sendFile(store.filePath(claims.key), {
        headers: { 'Content-Type': head.mime || 'application/octet-stream', 'Cache-Control': 'private, max-age=300', 'Content-Disposition': 'inline' },
        acceptRanges: true,
        lastModified: false,
        etag: false,
      }, (error) => (error ? reject(error) : resolve()));
    });
  }));
}
