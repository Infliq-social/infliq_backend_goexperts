import type { Server } from 'http';
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { emit, JWT_SECRET, startHarness, uuid, wait, type Harness } from './harness';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { freePort } = require('../../../tests/support/infra');

let h: Harness;
let gateway: Server;
let gatewayUrl: string;

beforeAll(async () => {
  h = await startHarness();
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.REALTIME_SERVICE_URL = h.url;
  const port = await freePort();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const APIGateway = require('../../gateway/src/index').default;
  gateway = new APIGateway({ port, environment: 'test' }).start();
  await wait(100);
  gatewayUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
  await h?.stop();
});

it('rejects a protected gateway route without an access token', async () => {
  const denied = await request(gatewayUrl).post('/api/conversations').send({ userId: uuid() });
  expect(denied.status).toBe(401);
  expect(denied.body.code).toBe('TOKEN_REQUIRED');
});

it('proxies realtime REST (including JSON bodies) and Socket.IO over WebSocket through the gateway', async () => {
  const [a, b] = [await h.user(), await h.user()];
  const created = await request(gatewayUrl)
    .post('/api/conversations')
    .set('Authorization', `Bearer ${a.token}`)
    .set('X-Device-Id', 'gateway-device-1')
    .send({ userId: b.id });
  expect(created.status).toBe(200);
  expect(created.body.peer.id).toBe(b.id);

  const socket = connect(gatewayUrl, { auth: { token: a.token, deviceId: 'gateway-device-1' }, transports: ['websocket'], reconnection: false, forceNew: true });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  const ack = await emit(socket, 'msg:send', { clientMessageId: uuid(), conversationId: created.body.id, kind: 'text', body: 'via gateway' });
  expect(ack).toMatchObject({ ok: true, data: { message: { body: 'via gateway' } } });
  socket.disconnect();

  const history = await request(gatewayUrl)
    .get(`/api/conversations/${created.body.id}/messages`)
    .set('Authorization', `Bearer ${b.token}`)
    .set('X-Device-Id', 'gateway-device-2');
  expect(history.body.items.map((m: any) => m.body)).toEqual(['via gateway']);
});
