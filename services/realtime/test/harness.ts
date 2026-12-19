import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import knex, { type Knex } from 'knex';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { createApp, type RealtimeApp } from '../src/app';
import { signAccessToken } from '../src/auth';
import { loadConfig, type Config } from '../src/config';
import type { Logger } from '../src/logger';
import type { ExpoMessage, PushProviders, SendResult } from '../src/pushProviders';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { startPostgres, startRedis, freePort } = require('../../../tests/support/infra');

export const JWT_SECRET = 'test-secret-0123456789abcdef';

export type TestUser = { id: string; username: string; token: string };
export type Ack<T = any> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: any } };

export class FakePush implements PushProviders {
  expoSent: ExpoMessage[] = [];
  voipSent: Array<{ token: string; payload: Record<string, unknown> }> = [];
  fcmSent: Array<{ token: string; data: Record<string, string> }> = [];
  unregistered = new Set<string>();

  async expo(messages: ExpoMessage[]): Promise<SendResult[]> {
    this.expoSent.push(...messages);
    return messages.map((m) => (this.unregistered.has(m.to) ? { ok: false, unregistered: true, error: 'DeviceNotRegistered' } : { ok: true }));
  }

  apnsVoip = async (token: string, payload: Record<string, unknown>): Promise<SendResult> => {
    this.voipSent.push({ token, payload });
    return this.unregistered.has(token) ? { ok: false, unregistered: true } : { ok: true };
  };

  fcmData = async (token: string, data: Record<string, string>): Promise<SendResult> => {
    this.fcmSent.push({ token, data });
    return this.unregistered.has(token) ? { ok: false, unregistered: true } : { ok: true };
  };

  reset() {
    this.expoSent = [];
    this.voipSent = [];
    this.fcmSent = [];
    this.unregistered.clear();
  }
}

export const silentLogger: Logger & { errors: string[] } = {
  errors: [],
  debug() {},
  info() {},
  warn() {},
  error(message, fields) {
    silentLogger.errors.push(`${message} ${JSON.stringify(fields ?? {})}`);
  },
};

export type Harness = {
  app: RealtimeApp;
  config: Config;
  db: Knex;
  redis: Redis;
  push: FakePush;
  url: string;
  user(username?: string, opts?: { privacy?: 'everyone' | 'following' | 'nobody'; expiresIn?: string }): Promise<TestUser>;
  socket(user: TestUser, deviceId?: string, token?: string): Promise<Socket>;
  http(user: TestUser, deviceId?: string): {
    get(url: string): request.Test;
    post(url: string): request.Test;
    put(url: string): request.Test;
    patch(url: string): request.Test;
    delete(url: string): request.Test;
  };
  stop(): Promise<void>;
};

let counter = 0;

export async function startHarness(env: Record<string, string> = {}): Promise<Harness> {
  const pg = await startPostgres();
  const rd = await startRedis();
  const db = knex({ client: 'pg', connection: pg.url, pool: { min: 0, max: pg.poolMax } });
  await db.migrate.latest({ directory: path.resolve(__dirname, '../../../database/migrations') });
  const redis = new Redis(rd.url);
  await redis.flushall();
  const port = await freePort();
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realtime-media-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET,
    ALLOW_DEV_TOKENS: 'true',
    REALTIME_PORT: String(port),
    REALTIME_PUBLIC_URL: `http://127.0.0.1:${port}`,
    MEDIA_LOCAL_DIR: mediaDir,
    TURN_SECRET: 'turn-test-secret',
    TURN_URLS: 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349?transport=tcp',
    CALL_RING_TIMEOUT_MS: '45000',
    CALL_RECONNECT_GRACE_MS: '30000',
    ...env,
  });
  const push = new FakePush();
  const app = createApp({ config, db, redis, providers: push, log: silentLogger, collectDefaultMetrics: false });
  await app.listen(port, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const sockets: Socket[] = [];

  const harness: Harness = {
    app,
    config,
    db,
    redis,
    push,
    url,
    async user(username, opts = {}) {
      counter += 1;
      const name = username ?? `user_${counter}_${Math.random().toString(36).slice(2, 7)}`;
      const [row] = await db('users')
        .insert({ username: name, email: `${name}@test.invalid`, password_hash: '!', name: name.toUpperCase(), message_privacy: opts.privacy ?? 'everyone' })
        .returning(['id', 'username']);
      return { id: row.id, username: row.username, token: signAccessToken(JWT_SECRET, { userId: row.id, username: row.username }, opts.expiresIn ?? '1h') };
    },
    socket(user, deviceId = `device-${user.username}`, token = user.token) {
      return new Promise((resolve, reject) => {
        const socket = connect(url, { auth: { token, deviceId }, transports: ['websocket'], reconnection: false, forceNew: true });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', (error) => reject(error));
      });
    },
    http(user, deviceId = `device-${user.username}`) {
      const agent = request(app.server);
      const withAuth = (test: request.Test) => test.set('Authorization', `Bearer ${user.token}`).set('X-Device-Id', deviceId);
      return {
        get: (u) => withAuth(agent.get(u)),
        post: (u) => withAuth(agent.post(u)),
        put: (u) => withAuth(agent.put(u)),
        patch: (u) => withAuth(agent.patch(u)),
        delete: (u) => withAuth(agent.delete(u)),
      };
    },
    async stop() {
      for (const socket of sockets) socket.disconnect();
      await app.close();
      redis.disconnect();
      await db.destroy();
      await rd.stop();
      await pg.stop();
      fs.rmSync(mediaDir, { recursive: true, force: true });
    },
  };
  return harness;
}

export function emit<T = any>(socket: Socket, event: string, payload: unknown, timeoutMs = 5000): Promise<Ack<T>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), timeoutMs);
    socket.emit(event, payload, (response: Ack<T>) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

export function next<T = any>(socket: Socket, event: string, timeoutMs = 5000, filter: (data: T) => boolean = () => true): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timed out waiting for ${event}`));
    }, timeoutMs);
    const handler = (data: T) => {
      if (!filter(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    };
    socket.on(event, handler);
  });
}

/** Resolves true if the event is NOT received within the window. */
export function silent(socket: Socket, event: string, windowMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const handler = () => {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(false);
    };
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve(true);
    }, windowMs);
    socket.on(event, handler);
  });
}

export const uuid = () => randomUUID();
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function conversationBetween(h: Harness, a: TestUser, b: TestUser): Promise<string> {
  const res = await h.http(a).post('/api/conversations').send({ userId: b.id });
  if (res.status !== 200) throw new Error(`create conversation failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id;
}
