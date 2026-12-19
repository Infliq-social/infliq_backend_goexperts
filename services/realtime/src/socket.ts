import type { Socket } from 'socket.io';
import { normalizeDeviceId, verifyAccessToken, type Principal } from './auth';
import { deviceRoom, presenceRoom, userRoom } from './bus';
import { AppError, toAppError } from './errors';
import { HEARTBEAT_MS } from './presence';
import type { RuleName } from './rateLimit';
import type { Services } from './services';
import * as v from './validation';

type Ack = (response: { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } }) => void;

type SocketData = {
  principal: Principal;
  watching: Set<string>;
  expiryTimer?: NodeJS.Timeout;
  violations?: { count: number; since: number };
};

const MAX_VIOLATIONS = 30;
const VIOLATION_WINDOW_MS = 60_000;

const data = (socket: Socket) => socket.data as SocketData;

export function attachSocket(s: Services) {
  const { io } = s;
  const pending = new Set<Promise<void>>();
  const track = (work: Promise<void>) => {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };

  io.use((socket, next) => {
    try {
      const auth = (socket.handshake.auth ?? {}) as Record<string, unknown>;
      const token = typeof auth.token === 'string' ? auth.token : '';
      if (!token) throw new AppError('UNAUTHENTICATED', 'Sign in to continue.');
      const claims = verifyAccessToken(token, s.config.jwtSecret);
      const deviceId = normalizeDeviceId(auth.deviceId);
      if (!deviceId) throw new AppError('VALIDATION', 'deviceId is required.');
      socket.data = { principal: { ...claims, deviceId }, watching: new Set<string>() } satisfies SocketData;
      next();
    } catch (error) {
      const appError = toAppError(error);
      const err = new Error(appError.message) as Error & { data?: unknown };
      err.data = { code: appError.code, ...(appError.details ?? {}) };
      next(err);
    }
  });

  const scheduleExpiry = (socket: Socket) => {
    const state = data(socket);
    if (state.expiryTimer) clearTimeout(state.expiryTimer);
    const expiresAt = state.principal.expiresAt;
    if (!expiresAt) return;
    const delay = Math.max(0, Math.min(expiresAt - Date.now(), 2_147_000_000));
    state.expiryTimer = setTimeout(() => {
      socket.emit('session:expired', { reason: 'token_expired' });
      socket.disconnect(true);
    }, delay);
    state.expiryTimer.unref();
  };

  io.on('connection', (socket) => {
    const { principal } = data(socket);
    const { userId, deviceId } = principal;
    s.metrics.socketsConnected.inc();
    socket.join([userRoom(userId), deviceRoom(userId, deviceId)]);
    scheduleExpiry(socket);

    track(s.presence.connect(userId, deviceId, socket.id)
      .then(() => s.calls.deviceConnected(userId, deviceId, (event, payload) => socket.emit(event, payload)))
      .catch((error) => s.log.error('socket connect hooks failed', { error: (error as Error).message })));

    const on = (event: string, rule: RuleName | null, handler: (input: unknown) => Promise<unknown>) => {
      socket.on(event, (input: unknown, maybeAck?: unknown) => track(handle(input, maybeAck)));
      const handle = async (input: unknown, maybeAck?: unknown) => {
        const ack: Ack = typeof maybeAck === 'function' ? (maybeAck as Ack) : () => {};
        const end = s.metrics.eventLatency.startTimer({ event });
        try {
          if (rule) await s.limiter.consume(rule, userId);
          const result = await handler(input);
          ack({ ok: true, data: result ?? null });
          s.metrics.socketEvents.inc({ event, result: 'ok' });
        } catch (error) {
          const appError = toAppError(error);
          if (appError.code === 'INTERNAL') s.log.error('socket event failed', { event, error: (error as Error)?.message, stack: (error as Error)?.stack });
          ack({ ok: false, error: { code: appError.code, message: appError.message, ...(appError.details ? { details: appError.details } : {}) } });
          s.metrics.socketEvents.inc({ event, result: appError.code });
          if (appError.code === 'RATE_LIMITED') {
            const state = data(socket);
            const now = Date.now();
            if (!state.violations || now - state.violations.since > VIOLATION_WINDOW_MS) state.violations = { count: 0, since: now };
            state.violations.count += 1;
            if (state.violations.count > MAX_VIOLATIONS) {
              s.log.warn('socket disconnected for repeated rate-limit violations', { userId, deviceId });
              socket.emit('session:throttled', { retryAfterMs: VIOLATION_WINDOW_MS });
              socket.disconnect(true);
            }
          }
        } finally {
          end();
        }
      };
    };

    on('auth:refresh', null, async (input) => {
      const { token } = v.parse(v.authRefresh, input);
      const claims = verifyAccessToken(token, s.config.jwtSecret);
      if (claims.userId !== userId) throw new AppError('FORBIDDEN', 'Token belongs to another account.');
      data(socket).principal = { ...claims, deviceId };
      scheduleExpiry(socket);
      return { expiresAt: claims.expiresAt ? new Date(claims.expiresAt).toISOString() : null };
    });

    on('msg:send', 'msgSend', async (input) => s.messaging.send(userId, v.parse(v.sendMessage, input)));

    on('msg:delivered', 'receipt', async (input) => {
      const r = v.parse(v.receipt, input);
      return s.messaging.receipt(userId, r.conversationId, r.upToSeq, 'delivered');
    });

    on('msg:read', 'receipt', async (input) => {
      const r = v.parse(v.receipt, input);
      return s.messaging.receipt(userId, r.conversationId, r.upToSeq, 'read');
    });

    on('typing', 'typing', async (input) => {
      const t = v.parse(v.typing, input);
      const members = await s.messaging.assertMember(t.conversationId, userId);
      const peer = s.messaging.peerOf(members, userId);
      if (!peer || (await s.users.isBlockedEitherWay(userId, peer))) return { delivered: false };
      s.bus.toUser(peer, 'typing', { conversationId: t.conversationId, userId, active: t.active });
      return { delivered: true };
    });

    on('sync', 'sync', async (input) => {
      const q = v.parse(v.sync, input ?? {});
      return s.messaging.sync(userId, q.cursors, q.limit);
    });

    on('presence:watch', 'presenceWatch', async (input) => {
      const { userIds } = v.parse(v.presenceWatch, input);
      const allowed = new Set(await s.messaging.sharesConversation(userId, userIds));
      const state = data(socket);
      for (const id of state.watching) {
        if (!allowed.has(id)) socket.leave(presenceRoom(id));
      }
      for (const id of allowed) socket.join(presenceRoom(id));
      state.watching = allowed;
      return { items: await s.presence.status([...allowed]) };
    });

    on('call:invite', 'callInvite', async (input) => s.calls.invite(userId, deviceId, v.parse(v.callInvite, input)));
    on('call:ringing', 'callControl', async (input) => s.calls.ringing(userId, v.parse(v.callRef, input).callId));
    on('call:accept', 'callControl', async (input) => s.calls.accept(userId, deviceId, v.parse(v.callRef, input).callId, socket.id));
    on('call:reject', 'callControl', async (input) => s.calls.reject(userId, v.parse(v.callRef, input).callId));
    on('call:cancel', 'callControl', async (input) => s.calls.cancel(userId, v.parse(v.callRef, input).callId));
    on('call:end', 'callControl', async (input) => {
      const e = v.parse(v.callEnd, input);
      return s.calls.end(userId, deviceId, e.callId, e.reason);
    });
    on('call:connected', 'callControl', async (input) => s.calls.connected(userId, deviceId, v.parse(v.callRef, input).callId));
    on('call:signal', 'callSignal', async (input) => s.calls.signal(userId, deviceId, v.parse(v.callSignal, input)));

    socket.on('disconnect', () => {
      s.metrics.socketsConnected.dec();
      const state = data(socket);
      if (state.expiryTimer) clearTimeout(state.expiryTimer);
      track((async () => {
        await s.presence.disconnect(userId, deviceId, socket.id);
        const stillOnline = (await s.presence.onlineDevices(userId)).includes(deviceId);
        if (!stillOnline) await s.calls.deviceDisconnected(userId, deviceId);
      })().catch((error) => s.log.error('socket disconnect hooks failed', { error: (error as Error).message })));
    });
  });

  const heartbeat = setInterval(() => {
    const entries = [...io.of('/').sockets.values()].map((socket) => ({
      userId: data(socket).principal.userId,
      deviceId: data(socket).principal.deviceId,
      socketId: socket.id,
    }));
    s.presence.heartbeat(entries).catch((error) => s.log.warn('presence heartbeat failed', { error: (error as Error).message }));
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    stop: () => clearInterval(heartbeat),
    drain: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
