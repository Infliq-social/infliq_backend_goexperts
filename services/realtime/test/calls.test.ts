import crypto from 'crypto';
import { conversationBetween, emit, next, silent, silentLogger, startHarness, uuid, wait, type Harness, type TestUser } from './harness';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(() => h.push.reset());

async function eventually<T>(fn: () => Promise<T> | T, check: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (check(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await wait(25);
  }
}

async function pair(): Promise<[TestUser, TestUser, string]> {
  const [a, b] = [await h.user(), await h.user()];
  return [a, b, await conversationBetween(h, a, b)];
}

describe('call lifecycle', () => {
  it('invites, rings, accepts on one device, relays signaling, connects, ends and records history', async () => {
    const [caller, callee, conversationId] = await pair();
    const sc = await h.socket(caller, 'caller-phone-1');
    const phone = await h.socket(callee, 'callee-phone-1');
    const tablet = await h.socket(callee, 'callee-tablet1');

    const callId = uuid();
    const incomingPhone = next(phone, 'call:incoming');
    const incomingTablet = next(tablet, 'call:incoming');
    const invite = await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'video' });
    expect(invite).toMatchObject({ ok: true, data: { callId, state: 'ringing', conversationId, peer: { id: callee.id } } });
    expect(await incomingPhone).toMatchObject({ callId, media: 'video', caller: { id: caller.id }, conversationId });
    await incomingTablet;

    const retry = await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'video' });
    expect(retry).toMatchObject({ ok: true, data: { callId, state: 'ringing' } });

    const ringing = next(sc, 'call:ringing');
    await emit(phone, 'call:ringing', { callId });
    await ringing;

    const accepted = next(sc, 'call:accepted');
    const elsewhere = next(tablet, 'call:answered-elsewhere');
    const phoneQuiet = silent(phone, 'call:answered-elsewhere');
    expect(await emit(phone, 'call:accept', { callId })).toMatchObject({ ok: true, data: { state: 'accepted', calleeDeviceId: 'callee-phone-1' } });
    expect(await accepted).toEqual({ callId, calleeDeviceId: 'callee-phone-1' });
    expect(await elsewhere).toMatchObject({ callId, deviceId: 'callee-phone-1' });
    expect(await phoneQuiet).toBe(true);
    expect(await emit(phone, 'call:accept', { callId })).toMatchObject({ ok: true });
    expect(await emit(tablet, 'call:accept', { callId })).toMatchObject({ ok: false, error: { code: 'ANSWERED_ELSEWHERE' } });

    const offer = next(phone, 'call:signal');
    const tabletQuiet = silent(tablet, 'call:signal');
    expect(await emit(sc, 'call:signal', { callId, type: 'offer', payload: { type: 'offer', sdp: 'v=0 fake' } })).toMatchObject({ ok: true });
    expect(await offer).toEqual({ callId, type: 'offer', payload: { type: 'offer', sdp: 'v=0 fake' } });
    expect(await tabletQuiet).toBe(true);
    const answer = next(sc, 'call:signal');
    await emit(phone, 'call:signal', { callId, type: 'answer', payload: { type: 'answer', sdp: 'v=0 fake' } });
    expect(await answer).toMatchObject({ type: 'answer' });
    expect(await emit(tablet, 'call:signal', { callId, type: 'candidate', payload: {} })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(await emit(sc, 'call:signal', { callId, type: 'offer', payload: { sdp: 'x'.repeat(40_000) } })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });

    const connected = next(sc, 'call:connected');
    await emit(sc, 'call:connected', { callId });
    await connected;
    expect((await h.db('calls').where({ id: callId }).first()).state).toBe('connected');

    const turn = await h.http(caller, 'caller-phone-1').get('/api/turn-credentials');
    expect(turn.status).toBe(200);
    const relay = turn.body.iceServers.find((s: any) => s.username);
    expect(relay.urls).toEqual(['turn:turn.example.test:3478?transport=udp', 'turns:turn.example.test:5349?transport=tcp']);
    expect(relay.username).toMatch(new RegExp(`^\\d+:${caller.id}$`));
    expect(relay.credential).toBe(crypto.createHmac('sha1', 'turn-test-secret').update(relay.username).digest('base64'));

    await wait(1100);
    const endedCallee = next(phone, 'call:ended');
    const record = next(phone, 'msg:new', 3000, (m: any) => m.kind === 'call');
    expect(await emit(sc, 'call:end', { callId })).toMatchObject({ ok: true, data: { state: 'ended', endReason: 'completed' } });
    expect(await endedCallee).toMatchObject({ callId, reason: 'completed' });
    const message = await record;
    expect(message).toMatchObject({ conversationId, clientMessageId: callId, call: { callId, media: 'video', endReason: 'completed', callerId: caller.id } });
    expect(message.call.durationS).toBeGreaterThanOrEqual(1);

    const row = await h.db('calls').where({ id: callId }).first();
    expect(row).toMatchObject({ state: 'ended', end_reason: 'completed', answered_device_id: 'callee-phone-1' });
    expect(await h.redis.get(`user_call:${caller.id}`)).toBeNull();
    expect(await h.redis.get(`user_call:${callee.id}`)).toBeNull();
    expect((await h.http(caller).get('/api/turn-credentials')).status).toBe(403);

    const history = await h.http(callee).get('/api/calls');
    expect(history.body.items[0]).toMatchObject({ callId, direction: 'incoming', media: 'video', endReason: 'completed', missed: false, peer: { id: caller.id } });
    expect((await h.http(caller).get('/api/calls')).body.items[0]).toMatchObject({ callId, direction: 'outgoing' });
    expect(await emit(sc, 'call:end', { callId })).toMatchObject({ ok: true, data: { state: 'ended' } });
  });

  it('declines and cancels', async () => {
    const [caller, callee] = await pair();
    const sc = await h.socket(caller, 'caller-decline');
    const se = await h.socket(callee, 'callee-decline');
    const declined = uuid();
    await emit(sc, 'call:invite', { callId: declined, calleeId: callee.id, media: 'audio' });
    expect(await emit(sc, 'call:reject', { callId: declined })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const ended = next(sc, 'call:ended');
    expect(await emit(se, 'call:reject', { callId: declined })).toMatchObject({ ok: true });
    expect(await ended).toMatchObject({ callId: declined, reason: 'rejected' });

    const cancelled = uuid();
    await emit(sc, 'call:invite', { callId: cancelled, calleeId: callee.id, media: 'audio' });
    const calleeEnded = next(se, 'call:ended');
    expect(await emit(se, 'call:cancel', { callId: cancelled })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    await emit(sc, 'call:cancel', { callId: cancelled });
    expect(await calleeEnded).toMatchObject({ reason: 'cancelled' });
    expect((await h.http(callee).get('/api/calls')).body.items[0]).toMatchObject({ callId: cancelled, missed: true });
    expect(await emit(se, 'call:accept', { callId: cancelled })).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });
  });

  it('reports busy and blocks a second outgoing call', async () => {
    const [a, b] = await pair();
    const c = await h.user();
    await conversationBetween(h, c, b);
    const sa = await h.socket(a, 'busy-a-00001');
    const sc = await h.socket(c, 'busy-c-00001');
    const first = uuid();
    await emit(sa, 'call:invite', { callId: first, calleeId: b.id, media: 'audio' });

    const busy = await emit(sc, 'call:invite', { callId: uuid(), calleeId: b.id, media: 'audio' });
    expect(busy).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(await h.redis.get(`user_call:${c.id}`)).toBeNull();
    const busyRecord = (await h.http(b).get('/api/calls')).body.items.find((i: any) => i.peer.id === c.id);
    expect(busyRecord).toMatchObject({ endReason: 'busy', missed: true });

    const second = await emit(sa, 'call:invite', { callId: uuid(), calleeId: c.id, media: 'audio' });
    expect(second).toMatchObject({ ok: false, error: { code: 'IN_CALL' } });
    await emit(sa, 'call:cancel', { callId: first });
  });

  it('ends an unanswered call as missed after the ring timeout', async () => {
    const [caller, callee] = await pair();
    const sc = await h.socket(caller, 'timeout-a-001');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'audio' });
    await h.app.services.calls.sweep(Date.now() + 10_000);
    expect((await h.app.services.calls.snapshot(callId))!.state).toBe('ringing');
    const ended = next(sc, 'call:ended');
    await h.app.services.calls.sweep(Date.now() + 46_000);
    expect(await ended).toMatchObject({ callId, reason: 'missed' });
    expect((await h.db('calls').where({ id: callId }).first()).end_reason).toBe('missed');
  });

  it('keeps a call through a short disconnect and fails it after the reconnect grace', async () => {
    const [caller, callee] = await pair();
    let sc = await h.socket(caller, 'grace-caller1');
    const se = await h.socket(callee, 'grace-callee1');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'audio' });
    await emit(se, 'call:accept', { callId });
    await emit(sc, 'call:connected', { callId });

    const reconnecting = next(se, 'call:peer-reconnecting');
    sc.disconnect();
    expect(await reconnecting).toEqual({ callId });
    const reconnected = next(se, 'call:peer-reconnected');
    sc = await h.socket(caller, 'grace-caller1');
    const resume = await next(sc, 'call:resume');
    expect(resume).toMatchObject({ callId, role: 'caller', state: 'connected' });
    await reconnected;
    await h.app.services.calls.sweep(Date.now() + 31_000);
    expect((await h.app.services.calls.snapshot(callId))!.state).toBe('connected');

    const gone = next(se, 'call:peer-reconnecting');
    sc.disconnect();
    await gone;
    const ended = next(se, 'call:ended');
    await h.app.services.calls.sweep(Date.now() + 31_000);
    expect(await ended).toMatchObject({ callId, reason: 'failed' });
  });

  it('re-delivers a ringing call to a device that connects late', async () => {
    const [caller, callee] = await pair();
    const sc = await h.socket(caller, 'late-caller01');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'video' });
    const late = await h.socket(callee, 'late-callee01');
    expect(await next(late, 'call:incoming')).toMatchObject({ callId, caller: { id: caller.id } });
    expect((await h.http(callee).get(`/api/calls/${callId}`)).body).toMatchObject({ callId, state: 'ringing' });
    expect((await h.http(await h.user()).get(`/api/calls/${callId}`)).status).toBe(404);
    await emit(sc, 'call:cancel', { callId });
  });

  it('ends the call when a participant blocks the other, and refuses calls while blocked', async () => {
    const [caller, callee] = await pair();
    const sc = await h.socket(caller, 'block-caller1');
    const se = await h.socket(callee, 'block-callee1');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'audio' });
    await emit(se, 'call:accept', { callId });
    const ended = next(sc, 'call:ended');
    await h.http(callee).post('/api/blocks').send({ userId: caller.id }).expect(200);
    expect(await ended).toMatchObject({ callId });
    expect(await emit(sc, 'call:invite', { callId: uuid(), calleeId: callee.id, media: 'audio' })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
  });

  it('enforces call privacy and rejects strangers', async () => {
    const closed = await h.user(undefined, { privacy: 'nobody' });
    const stranger = await h.user();
    const ss = await h.socket(stranger, 'stranger-call1');
    expect(await emit(ss, 'call:invite', { callId: uuid(), calleeId: closed.id, media: 'audio' })).toMatchObject({ ok: false, error: { code: 'PRIVACY' } });
    expect(await h.redis.get(`user_call:${stranger.id}`)).toBeNull();
    const outsider = await h.socket(await h.user(), 'outsider-call1');
    const [caller, callee] = await pair();
    const sc = await h.socket(caller, 'priv-caller01');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'audio' });
    expect(await emit(outsider, 'call:accept', { callId })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await emit(outsider, 'call:signal', { callId, type: 'candidate', payload: {} })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    await emit(sc, 'call:cancel', { callId });
  });
});

describe('push routing', () => {
  it('sends VoIP to iOS, FCM data to Android, Expo to the rest, and cleans up dead tokens', async () => {
    const [caller, callee, conversationId] = await pair();
    const voip = 'a'.repeat(64);
    const fcm = 'fcm-token-'.padEnd(40, 'x');
    const expo = 'ExponentPushToken[web-device-token-1]';
    await h.http(callee, 'callee-ios-0001').post('/api/devices').send({ platform: 'ios', voipToken: voip, expoPushToken: 'ExponentPushToken[ios-expo-token-1]' }).expect(200);
    await h.http(callee, 'callee-and-0001').post('/api/devices').send({ platform: 'android', fcmToken: fcm }).expect(200);
    await h.http(callee, 'callee-web-0001').post('/api/devices').send({ platform: 'web', expoPushToken: expo }).expect(200);
    h.push.unregistered.add(expo);

    const sc = await h.socket(caller, 'push-caller01');
    const callId = uuid();
    await emit(sc, 'call:invite', { callId, calleeId: callee.id, media: 'video' });
    await eventually(() => h.push.expoSent.length + h.push.voipSent.length + h.push.fcmSent.length, (n) => n >= 3);
    expect(h.push.voipSent).toEqual([{ token: voip, payload: { incomingCall: expect.objectContaining({ serverCallId: callId, hasVideo: true, caller: expect.objectContaining({ id: caller.id }), metadata: expect.objectContaining({ conversationId }) }) } }]);
    expect(h.push.fcmSent[0]!.token).toBe(fcm);
    expect(JSON.parse(h.push.fcmSent[0]!.data.incomingCall!)).toMatchObject({ serverCallId: callId, hasVideo: true });
    expect(h.push.fcmSent[0]!.data.messageType).toBe('incomingCall');
    expect(h.push.expoSent).toEqual([expect.objectContaining({ to: expo, channelId: 'calls', data: expect.objectContaining({ serverCallId: callId }) })]);
    await eventually(() => h.db('devices').where({ user_id: callee.id, device_id: 'callee-web-0001' }).first(), (row) => row.expo_push_token === null);

    await emit(sc, 'call:cancel', { callId });
    await eventually(() => h.push.fcmSent, (sent) => sent.some((p) => p.data.type === 'call-stop'));
    await eventually(() => h.push.expoSent, (sent) => sent.some((m) => (m.data as any)?.type === 'missed-call'));
    expect(h.push.expoSent.find((m) => (m.data as any)?.type === 'missed-call')).toMatchObject({ to: 'ExponentPushToken[ios-expo-token-1]', body: 'Missed video call' });
  });

  it('pushes messages only to offline, unmuted devices, without previews of unsent messages', async () => {
    const [a, b, conversationId] = await pair();
    await h.http(b, 'b-offline-0001').post('/api/devices').send({ platform: 'ios', expoPushToken: 'ExponentPushToken[b-offline-token-1]' });
    await h.http(b, 'b-online-00001').post('/api/devices').send({ platform: 'android', expoPushToken: 'ExponentPushToken[b-online-token-01]' });
    await h.socket(b, 'b-online-00001');

    await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'hello there' });
    await eventually(() => h.push.expoSent, (sent) => sent.length >= 1);
    await wait(150);
    expect(h.push.expoSent).toEqual([expect.objectContaining({ to: 'ExponentPushToken[b-offline-token-1]', body: 'hello there', badge: 1, data: expect.objectContaining({ type: 'message', conversationId }) })]);

    h.push.reset();
    await h.http(b).put(`/api/conversations/${conversationId}/mute`).send({ mutedUntil: new Date(Date.now() + 3600_000).toISOString() }).expect(200);
    await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'muted' });
    await wait(300);
    expect(h.push.expoSent).toEqual([]);
  });

  it('moves a push token to the account that registered it last and stops pushing after logout', async () => {
    const [first, second] = [await h.user(), await h.user()];
    const token = 'ExponentPushToken[shared-phone-token]';
    await h.http(first, 'shared-phone-01').post('/api/devices').send({ platform: 'ios', expoPushToken: token }).expect(200);
    await h.http(second, 'shared-phone-01').post('/api/devices').send({ platform: 'ios', expoPushToken: token }).expect(200);
    const rows = await h.db('devices').where({ expo_push_token: token });
    expect(rows.map((r: any) => r.user_id)).toEqual([second.id]);
    await h.http(second, 'shared-phone-01').delete('/api/devices/current').expect(204);
    expect(await h.db('devices').where({ expo_push_token: token })).toEqual([]);
  });
});

it('logged no unexpected internal errors', () => {
  expect(silentLogger.errors).toEqual([]);
});
