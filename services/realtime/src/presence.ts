import type Redis from 'ioredis';
import type { Knex } from 'knex';
import { presenceRoom, type Bus } from './bus';

export const PRESENCE_TTL_MS = 90_000;
export const HEARTBEAT_MS = 30_000;

export type PresenceStatus = { userId: string; online: boolean; lastSeenAt: string | null };

/**
 * presence:{userId} is a sorted set of "<deviceId>|<socketId>" scored by expiry, so sockets
 * from a crashed instance age out instead of keeping a user online forever.
 */
export class Presence {
  constructor(private redis: Redis, private db: Knex, private bus: Bus) {}

  private key(userId: string) {
    return `presence:${userId}`;
  }

  private async live(userId: string): Promise<string[]> {
    const now = Date.now();
    await this.redis.zremrangebyscore(this.key(userId), 0, now);
    return this.redis.zrangebyscore(this.key(userId), now, '+inf');
  }

  async connect(userId: string, deviceId: string, socketId: string): Promise<void> {
    const before = await this.live(userId);
    await this.redis.multi()
      .zadd(this.key(userId), Date.now() + PRESENCE_TTL_MS, `${deviceId}|${socketId}`)
      .pexpire(this.key(userId), PRESENCE_TTL_MS * 2)
      .exec();
    if (!before.length) {
      this.bus.toRoom(presenceRoom(userId), 'presence', { userId, online: true, lastSeenAt: null } satisfies PresenceStatus);
    }
  }

  async heartbeat(entries: Array<{ userId: string; deviceId: string; socketId: string }>): Promise<void> {
    if (!entries.length) return;
    const expiry = Date.now() + PRESENCE_TTL_MS;
    const multi = this.redis.multi();
    for (const entry of entries) {
      multi.zadd(this.key(entry.userId), expiry, `${entry.deviceId}|${entry.socketId}`);
      multi.pexpire(this.key(entry.userId), PRESENCE_TTL_MS * 2);
    }
    await multi.exec();
  }

  async disconnect(userId: string, deviceId: string, socketId: string): Promise<void> {
    await this.redis.zrem(this.key(userId), `${deviceId}|${socketId}`);
    const remaining = await this.live(userId);
    if (remaining.length) return;
    const lastSeenAt = new Date();
    await this.redis.set(`lastseen:${userId}`, lastSeenAt.toISOString(), 'EX', 30 * 24 * 3600);
    await this.db('users').where({ id: userId }).update({ last_seen: lastSeenAt, is_online: false }).catch(() => {});
    this.bus.toRoom(presenceRoom(userId), 'presence', { userId, online: false, lastSeenAt: lastSeenAt.toISOString() } satisfies PresenceStatus);
  }

  async onlineDevices(userId: string): Promise<string[]> {
    const members = await this.live(userId);
    return [...new Set(members.map((member) => member.split('|')[0]!))];
  }

  async status(userIds: string[]): Promise<PresenceStatus[]> {
    return Promise.all(userIds.map(async (userId) => {
      const online = (await this.live(userId)).length > 0;
      const lastSeenAt = online ? null : await this.redis.get(`lastseen:${userId}`);
      return { userId, online, lastSeenAt };
    }));
  }
}
