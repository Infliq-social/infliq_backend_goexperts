import http from 'http';
import Redis from 'ioredis';
import knex, { type Knex } from 'knex';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Config } from './config';
import { createHttp } from './http';
import { createLogger, type Logger } from './logger';
import { createMetrics } from './metrics';
import { bullQueue } from './push';
import type { PushProviders } from './pushProviders';
import { buildServices, type Services } from './services';
import { attachSocket } from './socket';

export type AppOptions = {
  config: Config;
  db?: Knex;
  redis?: Redis;
  log?: Logger;
  providers?: PushProviders;
  /** Background workers: call sweeper, retention, push queue. Tests drive these manually. */
  background?: boolean;
  collectDefaultMetrics?: boolean;
};

export type RealtimeApp = {
  server: http.Server;
  services: Services;
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
};

export function createApp(options: AppOptions): RealtimeApp {
  const { config } = options;
  const log = options.log ?? createLogger();
  const metrics = createMetrics(options.collectDefaultMetrics ?? true);
  const ownsDb = !options.db;
  const ownsRedis = !options.redis;
  const db = options.db ?? knex({ client: 'pg', connection: config.databaseUrl, pool: { min: 0, max: config.dbPoolMax } });
  const redis = options.redis ?? new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  const pub = redis.duplicate();
  const sub = redis.duplicate();
  for (const [name, client] of [['main', redis], ['pub', pub], ['sub', sub]] as const) {
    if (name === 'main' && !ownsRedis) continue;
    client.on('error', (error) => log.warn('redis connection error', { client: name, error: error.message }));
  }

  const server = http.createServer();
  const io = new Server(server, {
    cors: { origin: config.corsOrigins.length ? config.corsOrigins : config.env !== 'production', credentials: false },
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 20_000,
    pingTimeout: 20_000,
    transports: ['websocket', 'polling'],
  });
  io.adapter(createAdapter(pub, sub));

  const services = buildServices({ config, db, redis, io, log, metrics, ...(options.providers ? { providers: options.providers } : {}) });
  server.on('request', createHttp(services));
  const sockets = attachSocket(services);

  let queue: { close(): Promise<void> } | undefined;
  if (options.background) {
    services.calls.start();
    services.retention.start();
    if (config.push.enabled) {
      const bull = bullQueue(config.redisUrl, services.push, log);
      services.push.setQueue(bull.enqueue);
      queue = bull;
    }
  }

  return {
    server,
    services,
    listen(port = config.port, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address();
          resolve(typeof address === 'object' && address ? address.port : port);
        });
      });
    },
    async close() {
      sockets.stop();
      services.calls.stop();
      services.retention.stop();
      io.local.disconnectSockets(true);
      await sockets.drain();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await sockets.drain();
      await queue?.close().catch(() => {});
      pub.disconnect();
      sub.disconnect();
      if (ownsRedis) redis.disconnect();
      if (ownsDb) await db.destroy();
    },
  };
}
