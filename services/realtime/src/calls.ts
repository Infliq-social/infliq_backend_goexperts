import type Redis from 'ioredis';
import type { Knex } from 'knex';
import { AppError } from './errors';
import type { Bus } from './bus';
import type { Config } from './config';
import type { Logger } from './logger';
import type { Messaging } from './messaging';
import type { Metrics } from './metrics';
import type { Profile, Users } from './users';

export type CallMedia = 'audio' | 'video';
export type CallState = 'ringing' | 'accepted' | 'connected' | 'ended';
export type EndReason = 'completed' | 'missed' | 'rejected' | 'busy' | 'cancelled' | 'timeout' | 'failed';

export type CallSnapshot = {
  callId: string;
  conversationId: string;
  media: CallMedia;
  state: CallState;
  callerId: string;
  calleeId: string;
  callerDeviceId: string;
  calleeDeviceId: string | null;
  createdAt: string;
  answeredAt: string | null;
  connectedAt: string | null;
  endReason: EndReason | null;
};

export interface CallNotifier {
  callInvite(call: CallSnapshot, caller: Profile, expiresAt: number): void;
  callStopRinging(call: CallSnapshot, reason: string, exceptDeviceId?: string): void;
  missedCall(call: CallSnapshot, caller: Profile): void;
}

const CAS = `
local state = redis.call('HGET', KEYS[1], 'state')
if not state then return 0 end
local allowed = false
for s in string.gmatch(ARGV[1], '[^,]+') do if s == state then allowed = true end end
if not allowed then return 0 end
for i = 2, #ARGV, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1]) end
return 1`;

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

const DEADLINES = 'calls:deadlines';
const LOCK_TTL_SECONDS = 5 * 3600;

export class Calls {
  private sweeper?: NodeJS.Timeout;

  constructor(
    private db: Knex,
    private redis: Redis,
    private bus: Bus,
    private users: Users,
    private messaging: Messaging,
    private notifier: CallNotifier,
    private metrics: Metrics,
    private log: Logger,
    private config: Config['calls'],
  ) {}

  private key(callId: string) {
    return `call:${callId}`;
  }

  private lockKey(userId: string) {
    return `user_call:${userId}`;
  }

  async snapshot(callId: string): Promise<CallSnapshot | null> {
    const h = await this.redis.hgetall(this.key(callId));
    if (!h.state) return null;
    const date = (v?: string) => (v ? new Date(Number(v)).toISOString() : null);
    return {
      callId,
      conversationId: h.conversationId!,
      media: h.media as CallMedia,
      state: h.state as CallState,
      callerId: h.callerId!,
      calleeId: h.calleeId!,
      callerDeviceId: h.callerDevice!,
      calleeDeviceId: h.calleeDevice || null,
      createdAt: date(h.createdAt)!,
      answeredAt: date(h.answeredAt),
      connectedAt: date(h.connectedAt),
      endReason: (h.endReason as EndReason) || null,
    };
  }

  private async transition(callId: string, from: CallState[], fields: Record<string, string | number>): Promise<boolean> {
    const args = Object.entries(fields).flatMap(([k, v]) => [k, String(v)]);
    return (await this.redis.eval(CAS, 1, this.key(callId), from.join(','), ...args)) === 1;
  }

  private async release(userId: string, callId: string) {
    await this.redis.eval(RELEASE, 1, this.lockKey(userId), callId);
  }

  async activeCallFor(userId: string): Promise<CallSnapshot | null> {
    const callId = await this.redis.get(this.lockKey(userId));
    return callId ? this.snapshot(callId) : null;
  }

  private requireParticipant(call: CallSnapshot | null, userId: string): CallSnapshot {
    if (!call || (call.callerId !== userId && call.calleeId !== userId)) throw new AppError('NOT_FOUND', 'Call not found.');
    return call;
  }

  async invite(userId: string, deviceId: string, input: { callId: string; calleeId: string; media: CallMedia }) {
    const existing = await this.snapshot(input.callId);
    if (existing) {
      if (existing.callerId !== userId) throw new AppError('CONFLICT', 'Call id already in use.');
      return existing;
    }
    const conversation = await this.messaging.getOrCreateDirect(userId, input.calleeId);
    const caller = (await this.users.profiles([userId])).get(userId)!;

    const claimed = await this.redis.set(this.lockKey(userId), input.callId, 'EX', LOCK_TTL_SECONDS, 'NX');
    if (!claimed && (await this.redis.get(this.lockKey(userId))) !== input.callId) {
      throw new AppError('IN_CALL', 'You are already in a call.');
    }

    const now = Date.now();
    const base = {
      callId: input.callId,
      conversationId: conversation.id,
      media: input.media,
      callerId: userId,
      calleeId: input.calleeId,
      callerDeviceId: deviceId,
      calleeDeviceId: null,
      createdAt: new Date(now).toISOString(),
      answeredAt: null,
      connectedAt: null,
    };
    try {
      await this.db('calls').insert({
        id: input.callId,
        conversation_id: conversation.id,
        caller_id: userId,
        callee_id: input.calleeId,
        media: input.media,
        state: 'ringing',
        caller_device_id: deviceId,
        created_at: new Date(now),
      });
    } catch (error) {
      await this.release(userId, input.callId);
      if ((error as any)?.code === '23505') throw new AppError('CONFLICT', 'Call id already in use.');
      throw error;
    }

    const calleeFree = await this.redis.set(this.lockKey(input.calleeId), input.callId, 'EX', LOCK_TTL_SECONDS, 'NX');
    if (!calleeFree) {
      const busy: CallSnapshot = { ...base, state: 'ended', endReason: 'busy' };
      await this.finishRecord(busy, 'busy', null);
      await this.release(userId, input.callId);
      this.notifier.missedCall(busy, caller);
      throw new AppError('BUSY', 'This person is on another call.');
    }

    await this.redis.multi()
      .hset(this.key(input.callId), {
        state: 'ringing',
        conversationId: conversation.id,
        media: input.media,
        callerId: userId,
        calleeId: input.calleeId,
        callerDevice: deviceId,
        calleeDevice: '',
        createdAt: String(now),
      })
      .expire(this.key(input.callId), LOCK_TTL_SECONDS)
      .zadd(DEADLINES, now + this.config.ringTimeoutMs, `${input.callId}|ring`)
      .zadd(DEADLINES, now + this.config.maxDurationMs, `${input.callId}|max`)
      .exec();

    const call = (await this.snapshot(input.callId))!;
    this.bus.toUser(input.calleeId, 'call:incoming', this.incomingPayload(call, caller));
    this.notifier.callInvite(call, caller, now + this.config.ringTimeoutMs);
    this.log.info('call invited', { callId: call.callId, media: call.media });
    return { ...call, peer: conversation.peer };
  }

  incomingPayload(call: CallSnapshot, caller: Profile) {
    return {
      callId: call.callId,
      conversationId: call.conversationId,
      media: call.media,
      caller,
      createdAt: call.createdAt,
      expiresAt: new Date(Date.parse(call.createdAt) + this.config.ringTimeoutMs).toISOString(),
    };
  }

  async ringing(userId: string, callId: string) {
    const call = this.requireParticipant(await this.snapshot(callId), userId);
    if (call.calleeId !== userId || call.state !== 'ringing') return call;
    this.bus.toDevice(call.callerId, call.callerDeviceId, 'call:ringing', { callId });
    return call;
  }

  async accept(userId: string, deviceId: string, callId: string, socketId?: string) {
    const current = this.requireParticipant(await this.snapshot(callId), userId);
    if (current.calleeId !== userId) throw new AppError('FORBIDDEN', 'Only the person being called can answer.');
    const now = Date.now();
    const won = await this.transition(callId, ['ringing'], { state: 'accepted', calleeDevice: deviceId, answeredAt: now });
    if (!won) {
      const after = (await this.snapshot(callId))!;
      if ((after.state === 'accepted' || after.state === 'connected') && after.calleeDeviceId === deviceId) return after;
      if (after.state === 'accepted' || after.state === 'connected') throw new AppError('ANSWERED_ELSEWHERE', 'Answered on another device.');
      throw new AppError('INVALID_STATE', 'This call has ended.');
    }
    await this.redis.zrem(DEADLINES, `${callId}|ring`);
    await this.db('calls').where({ id: callId }).update({ state: 'accepted', answered_at: new Date(now), answered_device_id: deviceId });
    this.metrics.callSetup.observe((now - Date.parse(current.createdAt)) / 1000);
    const call = (await this.snapshot(callId))!;
    this.bus.toDevice(call.callerId, call.callerDeviceId, 'call:accepted', { callId, calleeDeviceId: deviceId });
    this.bus.toUser(userId, 'call:answered-elsewhere', { callId, deviceId }, socketId);
    this.notifier.callStopRinging(call, 'answered-elsewhere', deviceId);
    return call;
  }

  async reject(userId: string, callId: string) {
    const call = this.requireParticipant(await this.snapshot(callId), userId);
    if (call.calleeId !== userId) throw new AppError('FORBIDDEN', 'Only the person being called can decline.');
    if (!(await this.transition(callId, ['ringing'], { state: 'ended', endReason: 'rejected' }))) return this.snapshot(callId);
    return this.finalize(call, 'rejected');
  }

  async cancel(userId: string, callId: string) {
    const call = this.requireParticipant(await this.snapshot(callId), userId);
    if (call.callerId !== userId) throw new AppError('FORBIDDEN', 'Only the caller can cancel.');
    if (!(await this.transition(callId, ['ringing'], { state: 'ended', endReason: 'cancelled' }))) return this.snapshot(callId);
    return this.finalize(call, 'cancelled');
  }

  async end(userId: string, deviceId: string, callId: string, reason?: 'completed' | 'failed') {
    const call = this.requireParticipant(await this.snapshot(callId), userId);
    if (call.state === 'ended') return call;
    if (call.state === 'ringing') return call.callerId === userId ? this.cancel(userId, callId) : this.reject(userId, callId);
    this.assertParticipantDevice(call, userId, deviceId);
    const finalReason: EndReason = reason === 'failed' ? 'failed' : 'completed';
    if (!(await this.transition(callId, ['accepted', 'connected'], { state: 'ended', endReason: finalReason }))) return this.snapshot(callId);
    if (finalReason === 'failed') this.metrics.callFailures.inc({ stage: call.connectedAt ? 'media' : 'connect' });
    return this.finalize(call, finalReason);
  }

  async connected(userId: string, deviceId: string, callId: string) {
    const call = this.requireParticipant(await this.snapshot(callId), userId);
    this.assertParticipantDevice(call, userId, deviceId);
    const now = Date.now();
    if (await this.transition(callId, ['accepted'], { state: 'connected', connectedAt: now })) {
      await this.db('calls').where({ id: callId }).update({ state: 'connected', connected_at: new Date(now) });
      if (call.answeredAt) this.metrics.callConnect.observe((now - Date.parse(call.answeredAt)) / 1000);
      this.bus.toUsers([call.callerId, call.calleeId], 'call:connected', { callId, connectedAt: new Date(now).toISOString() });
    }
    return this.snapshot(callId);
  }

  /** Server-initiated end, for example when one participant blocks the other. */
  async forceEnd(callId: string) {
    const call = await this.snapshot(callId);
    if (!call || call.state === 'ended') return;
    const reason: EndReason = call.state === 'ringing' ? 'cancelled' : 'completed';
    if (await this.transition(callId, ['ringing', 'accepted', 'connected'], { state: 'ended', endReason: reason })) await this.finalize(call, reason);
  }

  private assertParticipantDevice(call: CallSnapshot, userId: string, deviceId: string) {
    const expected = userId === call.callerId ? call.callerDeviceId : call.calleeDeviceId;
    if (expected !== deviceId) throw new AppError('FORBIDDEN', 'This call is active on another device.');
  }

  async signal(userId: string, deviceId: string, input: { callId: string; type: string; payload?: unknown }) {
    const call = this.requireParticipant(await this.snapshot(input.callId), userId);
    if (call.state !== 'accepted' && call.state !== 'connected') throw new AppError('INVALID_STATE', 'The call is not active.');
    this.assertParticipantDevice(call, userId, deviceId);
    const toCaller = userId === call.calleeId;
    const peerId = toCaller ? call.callerId : call.calleeId;
    const peerDevice = toCaller ? call.callerDeviceId : call.calleeDeviceId!;
    this.bus.toDevice(peerId, peerDevice, 'call:signal', { callId: input.callId, type: input.type, payload: input.payload });
    return { delivered: true };
  }

  /** A participating device dropped. Give it a grace period to reconnect before ending the call. */
  async deviceDisconnected(userId: string, deviceId: string) {
    const call = await this.activeCallFor(userId);
    if (!call || call.state === 'ended') return;
    const role = call.callerId === userId ? 'caller' : 'callee';
    const participating = role === 'caller' ? call.callerDeviceId === deviceId : call.calleeDeviceId === deviceId;
    if (!participating) return;
    await this.redis.zadd(DEADLINES, Date.now() + this.config.reconnectGraceMs, `${call.callId}|${role}-gone`);
    const peerId = role === 'caller' ? call.calleeId : call.callerId;
    this.bus.toUser(peerId, 'call:peer-reconnecting', { callId: call.callId });
  }

  /** Called when any device of a user connects: resume an active call or re-deliver a ringing one. */
  async deviceConnected(userId: string, deviceId: string, emit: (event: string, data: unknown) => void) {
    const call = await this.activeCallFor(userId);
    if (!call || call.state === 'ended') return;
    const role = call.callerId === userId ? 'caller' : 'callee';
    if (role === 'callee' && call.state === 'ringing') {
      const caller = (await this.users.profiles([call.callerId])).get(call.callerId);
      if (caller) emit('call:incoming', this.incomingPayload(call, caller));
      return;
    }
    const participating = role === 'caller' ? call.callerDeviceId === deviceId : call.calleeDeviceId === deviceId;
    if (!participating) return;
    const removed = await this.redis.zrem(DEADLINES, `${call.callId}|${role}-gone`);
    emit('call:resume', { ...call, role });
    if (removed) {
      const peerId = role === 'caller' ? call.calleeId : call.callerId;
      this.bus.toUser(peerId, 'call:peer-reconnected', { callId: call.callId });
    }
  }

  private async finishRecord(call: CallSnapshot, reason: EndReason, connectedAt: string | null) {
    const endedAt = Date.now();
    const durationS = connectedAt ? Math.max(0, Math.round((endedAt - Date.parse(connectedAt)) / 1000)) : 0;
    await this.db('calls').where({ id: call.callId }).update({ state: 'ended', end_reason: reason, ended_at: new Date(endedAt), duration_s: durationS });
    this.metrics.calls.inc({ media: call.media, end_reason: reason });
    await this.messaging.insertSystem(call.conversationId, call.callerId, call.callId, 'call', {
      callId: call.callId,
      media: call.media,
      endReason: reason,
      durationS,
      callerId: call.callerId,
    }).catch((error) => this.log.error('call record message failed', { callId: call.callId, error: (error as Error).message }));
    return durationS;
  }

  private async finalize(call: CallSnapshot, reason: EndReason) {
    const latest = (await this.snapshot(call.callId)) ?? call;
    const durationS = await this.finishRecord(latest, reason, latest.connectedAt);
    await Promise.all([this.release(call.callerId, call.callId), this.release(call.calleeId, call.callId)]);
    await this.redis.multi()
      .zrem(DEADLINES, `${call.callId}|ring`, `${call.callId}|max`, `${call.callId}|caller-gone`, `${call.callId}|callee-gone`)
      .hset(this.key(call.callId), { state: 'ended', endReason: reason })
      .expire(this.key(call.callId), 120)
      .exec();
    this.bus.toUsers([call.callerId, call.calleeId], 'call:ended', { callId: call.callId, reason, durationS });
    if (latest.state === 'ringing' || reason === 'missed' || reason === 'cancelled') {
      this.notifier.callStopRinging(latest, reason);
    }
    if (reason === 'missed' || reason === 'cancelled') {
      const caller = (await this.users.profiles([call.callerId])).get(call.callerId);
      if (caller) this.notifier.missedCall(latest, caller);
    }
    this.log.info('call ended', { callId: call.callId, reason, durationS });
    return { ...latest, state: 'ended' as const, endReason: reason };
  }

  /** Processes expired deadlines. ZREM ownership makes this safe across instances. */
  async sweep(now = Date.now()) {
    const due = await this.redis.zrangebyscore(DEADLINES, 0, now, 'LIMIT', 0, 100);
    for (const member of due) {
      if ((await this.redis.zrem(DEADLINES, member)) !== 1) continue;
      const [callId, kind] = member.split('|') as [string, string];
      const call = await this.snapshot(callId);
      if (!call || call.state === 'ended') continue;
      try {
        if (kind === 'ring') {
          if (await this.transition(callId, ['ringing'], { state: 'ended', endReason: 'missed' })) await this.finalize(call, 'missed');
        } else if (kind === 'caller-gone' || kind === 'callee-gone') {
          const ringing = call.state === 'ringing';
          const reason: EndReason = ringing ? 'cancelled' : 'failed';
          if (await this.transition(callId, ['ringing', 'accepted', 'connected'], { state: 'ended', endReason: reason })) {
            if (reason === 'failed') this.metrics.callFailures.inc({ stage: 'disconnect' });
            await this.finalize(call, reason);
          }
        } else if (kind === 'max') {
          if (await this.transition(callId, ['ringing', 'accepted', 'connected'], { state: 'ended', endReason: 'timeout' })) await this.finalize(call, 'timeout');
        }
      } catch (error) {
        this.log.error('call sweep failed', { callId, kind, error: (error as Error).message });
      }
    }
  }

  start() {
    this.sweeper = setInterval(() => {
      this.sweep().catch((error) => this.log.error('call sweeper error', { error: (error as Error).message }));
    }, this.config.sweepIntervalMs);
    this.sweeper.unref();
  }

  stop() {
    if (this.sweeper) clearInterval(this.sweeper);
  }

  async history(userId: string, limit: number, cursor?: string) {
    const query = this.db('calls as c')
      .joinRaw('JOIN users AS u ON u.id = CASE WHEN c.caller_id = ? THEN c.callee_id ELSE c.caller_id END', [userId])
      .where((w) => w.where('c.caller_id', userId).orWhere('c.callee_id', userId))
      .orderBy([{ column: 'c.created_at', order: 'desc' }, { column: 'c.id', order: 'desc' }])
      .limit(limit + 1)
      .select('c.*', 'u.username', 'u.name', 'u.avatar', 'u.is_verified');
    if (cursor) {
      const [at, id] = cursor.split('|');
      if (!at || !id || Number.isNaN(Date.parse(at))) throw new AppError('VALIDATION', 'Invalid cursor.');
      query.andWhere((w) => w.where('c.created_at', '<', at).orWhere((x) => x.where('c.created_at', '=', at).andWhere('c.id', '<', id)));
    }
    const rows = await query;
    const items = rows.slice(0, limit).map((row: any) => ({
      callId: row.id,
      conversationId: row.conversation_id,
      media: row.media,
      direction: row.caller_id === userId ? 'outgoing' : 'incoming',
      state: row.state,
      endReason: row.end_reason,
      missed: row.callee_id === userId && ['missed', 'cancelled', 'busy'].includes(row.end_reason),
      createdAt: new Date(row.created_at).toISOString(),
      connectedAt: row.connected_at ? new Date(row.connected_at).toISOString() : null,
      durationS: row.duration_s ?? 0,
      peer: { id: row.caller_id === userId ? row.callee_id : row.caller_id, username: row.username, name: row.name, avatar: row.avatar ?? null, isVerified: !!row.is_verified },
    }));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? `${last.createdAt}|${last.callId}` : null };
  }
}
