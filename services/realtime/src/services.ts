import type Redis from 'ioredis';
import type { Knex } from 'knex';
import type { Server } from 'socket.io';
import { presenceRoom, socketBus, userRoom, type Bus } from './bus';
import { Calls } from './calls';
import type { Config } from './config';
import { Devices } from './devices';
import type { Logger } from './logger';
import { Media } from './media';
import { Messaging } from './messaging';
import type { Metrics } from './metrics';
import { Presence } from './presence';
import { PushService, defaultProviders } from './push';
import type { PushProviders } from './pushProviders';
import { RateLimiter } from './rateLimit';
import { Retention } from './retention';
import { Safety } from './safety';
import { Users } from './users';

export type Services = {
  config: Config;
  db: Knex;
  redis: Redis;
  io: Server;
  log: Logger;
  metrics: Metrics;
  bus: Bus;
  limiter: RateLimiter;
  users: Users;
  media: Media;
  messaging: Messaging;
  presence: Presence;
  safety: Safety;
  devices: Devices;
  calls: Calls;
  push: PushService;
  retention: Retention;
};

export function buildServices(deps: {
  config: Config;
  db: Knex;
  redis: Redis;
  io: Server;
  log: Logger;
  metrics: Metrics;
  providers?: PushProviders;
}): Services {
  const { config, db, redis, io, log, metrics } = deps;
  const bus = socketBus(io);
  const users = new Users(db);
  const media = new Media(config);
  const presence = new Presence(redis, db, bus);
  const push = new PushService(db, redis, presence, config.push, deps.providers ?? defaultProviders(config.push), metrics, log);
  const messaging = new Messaging(db, redis, users, media, bus, metrics, (message, recipients) => push.messageCreated(message, recipients));
  const calls = new Calls(db, redis, bus, users, messaging, push, metrics, log, config.calls);
  const safety = new Safety(db, users, async (blockerId, blockedId) => {
    io.in(userRoom(blockedId)).socketsLeave(presenceRoom(blockerId));
    io.in(userRoom(blockerId)).socketsLeave(presenceRoom(blockedId));
    const call = await calls.activeCallFor(blockerId);
    if (call && (call.callerId === blockedId || call.calleeId === blockedId)) await calls.forceEnd(call.callId);
  });
  return {
    config,
    db,
    redis,
    io,
    log,
    metrics,
    bus,
    limiter: new RateLimiter(redis, metrics, log),
    users,
    media,
    messaging,
    presence,
    safety,
    devices: new Devices(db),
    calls,
    push,
    retention: new Retention(db, redis, config.retention, log),
  };
}
