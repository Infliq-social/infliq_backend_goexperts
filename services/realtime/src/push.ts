import type { Knex } from 'knex';
import type Redis from 'ioredis';
import type { CallNotifier, CallSnapshot } from './calls';
import type { Config } from './config';
import type { Logger } from './logger';
import type { MessageDto } from './messaging';
import type { Metrics } from './metrics';
import type { Presence } from './presence';
import type { Profile } from './users';
import { ApnsClient, ExpoPushClient, FcmClient, type ExpoMessage, type PushProviders, type SendResult } from './pushProviders';

export type PushJob =
  | { kind: 'message'; messageId: string; recipientId: string }
  | { kind: 'call-invite'; call: CallSnapshot; caller: Profile; expiresAt: number }
  | { kind: 'call-stop'; call: CallSnapshot; reason: string; exceptDeviceId?: string }
  | { kind: 'missed-call'; call: CallSnapshot; caller: Profile };

type DeviceRow = {
  id: string;
  device_id: string;
  platform: 'ios' | 'android' | 'web';
  expo_push_token: string | null;
  voip_token: string | null;
  fcm_token: string | null;
};

export type Enqueue = (job: PushJob) => Promise<void>;

export function defaultProviders(config: Config['push']): PushProviders {
  const expo = new ExpoPushClient(config.expoAccessToken);
  const apns = config.apns ? new ApnsClient(config.apns) : undefined;
  const fcm = config.fcmServiceAccountPath ? new FcmClient(config.fcmServiceAccountPath) : undefined;
  return {
    expo: (messages) => expo.send(messages),
    apnsVoip: apns ? (token, payload, opts) => apns.sendVoip(token, payload, opts) : undefined,
    fcmData: fcm ? (token, data, ttl) => fcm.sendData(token, data, ttl) : undefined,
  };
}

function previewFor(message: { kind: string; body: string | null }, previews: boolean): string {
  if (!previews) return 'New message';
  switch (message.kind) {
    case 'text': {
      const body = (message.body ?? '').replace(/\s+/g, ' ').trim();
      return body.length > 120 ? `${body.slice(0, 119)}…` : body;
    }
    case 'image': return 'Sent a photo';
    case 'video': return 'Sent a video';
    case 'audio': return 'Sent a voice message';
    default: return 'New message';
  }
}

/**
 * Decides who gets which push and sends it. Jobs run on a bull queue in production so
 * provider latency never blocks message sends; tests run them inline with fake providers.
 */
export class PushService implements CallNotifier {
  private enqueue: Enqueue;

  constructor(
    private db: Knex,
    private redis: Redis,
    private presence: Presence,
    private config: Config['push'],
    private providers: PushProviders,
    private metrics: Metrics,
    private log: Logger,
    enqueue?: Enqueue,
  ) {
    this.enqueue = enqueue ?? ((job) => this.process(job));
  }

  setQueue(enqueue: Enqueue) {
    this.enqueue = enqueue;
  }

  private submit(job: PushJob) {
    if (!this.config.enabled) return;
    this.enqueue(job).catch((error) => this.log.error('push enqueue failed', { kind: job.kind, error: (error as Error).message }));
  }

  messageCreated(message: MessageDto, recipients: string[]) {
    if (message.kind === 'call' || message.kind === 'system') return;
    for (const recipientId of recipients) this.submit({ kind: 'message', messageId: message.id, recipientId });
  }

  callInvite(call: CallSnapshot, caller: Profile, expiresAt: number) {
    this.submit({ kind: 'call-invite', call, caller, expiresAt });
  }

  callStopRinging(call: CallSnapshot, reason: string, exceptDeviceId?: string) {
    this.submit({ kind: 'call-stop', call, reason, ...(exceptDeviceId ? { exceptDeviceId } : {}) });
  }

  missedCall(call: CallSnapshot, caller: Profile) {
    this.submit({ kind: 'missed-call', call, caller });
  }

  private async devices(userId: string): Promise<DeviceRow[]> {
    return this.db('devices')
      .where({ user_id: userId })
      .whereNull('revoked_at')
      .select('id', 'device_id', 'platform', 'expo_push_token', 'voip_token', 'fcm_token');
  }

  private async pushAllowed(userId: string): Promise<boolean> {
    const row = await this.db('users').where({ id: userId, account_status: 'active' }).first('push_notifications');
    return !!row && row.push_notifications !== false;
  }

  private record(provider: string, kind: string, result: SendResult) {
    this.metrics.push.inc({ provider, kind, result: result.ok ? 'ok' : result.unregistered ? 'unregistered' : 'error' });
  }

  private async forget(device: DeviceRow, column: 'expo_push_token' | 'voip_token' | 'fcm_token') {
    await this.db('devices').where({ id: device.id }).update({ [column]: null });
  }

  private async sendExpo(kind: string, targets: Array<{ device: DeviceRow; message: ExpoMessage }>) {
    if (!targets.length) return;
    const results = await this.providers.expo(targets.map((t) => t.message));
    await Promise.all(results.map(async (result, index) => {
      this.record('expo', kind, result);
      if (result.unregistered) await this.forget(targets[index]!.device, 'expo_push_token');
    }));
  }

  async process(job: PushJob): Promise<void> {
    switch (job.kind) {
      case 'message': return this.processMessage(job.messageId, job.recipientId);
      case 'call-invite': return this.processCallInvite(job.call, job.caller, job.expiresAt);
      case 'call-stop': return this.processCallStop(job.call, job.reason, job.exceptDeviceId);
      case 'missed-call': return this.processMissedCall(job.call, job.caller);
    }
  }

  private async processMessage(messageId: string, recipientId: string) {
    const message = await this.db('messages as m')
      .join('users as s', 's.id', 'm.sender_id')
      .join('conversation_members as cm', function joinMember() {
        this.on('cm.conversation_id', '=', 'm.conversation_id');
      })
      .where({ 'm.id': messageId, 'cm.user_id': recipientId })
      .first('m.id', 'm.conversation_id', 'm.kind', 'm.body', 'm.deleted_at', 'm.seq', 'm.sender_id', 's.name as sender_name', 's.username as sender_username', 'cm.muted_until', 'cm.last_read_seq');
    if (!message || message.deleted_at) return;
    if (Number(message.last_read_seq) >= Number(message.seq)) return;
    if (message.muted_until && new Date(message.muted_until).getTime() > Date.now()) return;
    if (!(await this.pushAllowed(recipientId))) return;
    const blocked = await this.db('user_blocks').where({ blocker_id: recipientId, blocked_id: message.sender_id }).first('blocker_id');
    if (blocked) return;

    const online = new Set(await this.presence.onlineDevices(recipientId));
    const devices = (await this.devices(recipientId)).filter((d) => d.expo_push_token && !online.has(d.device_id));
    if (!devices.length) return;
    const badge = await this.unread(recipientId);
    await this.sendExpo('message', devices.map((device) => ({
      device,
      message: {
        to: device.expo_push_token!,
        title: message.sender_name || message.sender_username,
        body: previewFor(message, this.config.messagePreviews),
        sound: 'default',
        badge,
        channelId: 'messages',
        threadId: message.conversation_id,
        priority: 'high',
        data: { type: 'message', conversationId: message.conversation_id, messageId: message.id },
      },
    })));
  }

  private async unread(userId: string): Promise<number> {
    const row = await this.db('conversation_members as me')
      .join('messages as m', 'm.conversation_id', 'me.conversation_id')
      .where('me.user_id', userId)
      .whereNull('me.hidden_at')
      .whereRaw('m.seq > GREATEST(me.last_read_seq, me.cleared_before_seq)')
      .whereNot('m.sender_id', userId)
      .whereNull('m.deleted_at')
      .count<{ count: string }[]>('m.id as count');
    return Number(row[0]?.count ?? 0);
  }

  private async stillRinging(callId: string): Promise<boolean> {
    return (await this.redis.hget(`call:${callId}`, 'state')) === 'ringing';
  }

  private async processCallInvite(call: CallSnapshot, caller: Profile, expiresAt: number) {
    if (Date.now() > expiresAt || !(await this.stillRinging(call.callId))) return;
    if (!(await this.pushAllowed(call.calleeId))) return;
    const online = new Set(await this.presence.onlineDevices(call.calleeId));
    // Shape expected by expo-callkit-telecom, which reports the call to the OS before JS starts.
    const incomingCall = {
      eventId: call.callId,
      serverCallId: call.callId,
      hasVideo: call.media === 'video',
      startedAt: call.createdAt,
      caller: {
        id: caller.id,
        displayName: caller.name || caller.username,
        avatarUrl: caller.avatar ?? '',
      },
      metadata: { conversationId: call.conversationId, media: call.media },
    };
    const expoTargets: Array<{ device: DeviceRow; message: ExpoMessage }> = [];
    for (const device of await this.devices(call.calleeId)) {
      if (device.platform === 'ios' && device.voip_token && this.providers.apnsVoip) {
        const result = await this.providers.apnsVoip(device.voip_token, { incomingCall }, { id: call.callId, expiresAt });
        this.record('apns', 'call', result);
        if (result.unregistered) await this.forget(device, 'voip_token');
        if (result.ok) continue;
      }
      if (device.platform === 'android' && device.fcm_token && this.providers.fcmData) {
        const result = await this.providers.fcmData(device.fcm_token, {
          messageType: 'incomingCall',
          incomingCall: JSON.stringify(incomingCall),
        }, Math.max(1, Math.round((expiresAt - Date.now()) / 1000)));
        this.record('fcm', 'call', result);
        if (result.unregistered) await this.forget(device, 'fcm_token');
        if (result.ok) continue;
      }
      if (device.expo_push_token && !online.has(device.device_id)) {
        expoTargets.push({
          device,
          message: {
            to: device.expo_push_token,
            title: incomingCall.caller.displayName,
            body: call.media === 'video' ? 'Incoming video call' : 'Incoming voice call',
            sound: 'default',
            channelId: 'calls',
            categoryId: 'incoming_call',
            priority: 'high',
            ttl: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)),
            data: { type: 'call-invite', ...incomingCall },
          },
        });
      }
    }
    await this.sendExpo('call', expoTargets);
  }

  /** Android can dismiss a ringing notification from a data message. iOS ends CallKit via socket or call state on launch. */
  private async processCallStop(call: CallSnapshot, reason: string, exceptDeviceId?: string) {
    if (!this.providers.fcmData) return;
    for (const device of await this.devices(call.calleeId)) {
      if (device.platform !== 'android' || !device.fcm_token || device.device_id === exceptDeviceId) continue;
      const result = await this.providers.fcmData(device.fcm_token, { type: 'call-stop', callId: call.callId, reason }, 60);
      this.record('fcm', 'call-stop', result);
      if (result.unregistered) await this.forget(device, 'fcm_token');
    }
  }

  private async processMissedCall(call: CallSnapshot, caller: Profile) {
    if (!(await this.pushAllowed(call.calleeId))) return;
    const online = new Set(await this.presence.onlineDevices(call.calleeId));
    const devices = (await this.devices(call.calleeId)).filter((d) => d.expo_push_token && !online.has(d.device_id));
    await this.sendExpo('missed-call', devices.map((device) => ({
      device,
      message: {
        to: device.expo_push_token!,
        title: caller.name || caller.username,
        body: call.media === 'video' ? 'Missed video call' : 'Missed voice call',
        sound: 'default',
        channelId: 'messages',
        priority: 'high',
        data: { type: 'missed-call', callId: call.callId, conversationId: call.conversationId },
      },
    })));
  }
}

/** Production queue: bull on Redis, retried with backoff. Call invites expire quickly instead of retrying late. */
export function bullQueue(redisUrl: string, push: PushService, log: Logger) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Bull = require('bull');
  const queue = new Bull('realtime-push', redisUrl);
  queue.process(8, async (job: { data: PushJob }) => push.process(job.data));
  queue.on('failed', (job: { data: PushJob }, error: Error) => log.warn('push job failed', { kind: job.data.kind, error: error.message }));
  const enqueue: Enqueue = async (job) => {
    const isCall = job.kind === 'call-invite' || job.kind === 'call-stop';
    await queue.add(job, {
      attempts: isCall ? 2 : 4,
      backoff: { type: 'exponential', delay: isCall ? 500 : 2000 },
      priority: isCall ? 1 : 5,
      removeOnComplete: true,
      removeOnFail: 200,
      timeout: 15_000,
    });
  };
  return { enqueue, close: () => queue.close() };
}
