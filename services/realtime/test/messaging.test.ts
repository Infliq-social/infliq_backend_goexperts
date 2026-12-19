import jwt from 'jsonwebtoken';
import request from 'supertest';
import { conversationBetween, emit, JWT_SECRET, next, silent, silentLogger, startHarness, uuid, wait, type Harness } from './harness';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

describe('authentication', () => {
  it('rejects sockets without a valid access token or device id', async () => {
    const alice = await h.user();
    await expect(h.socket(alice, 'device-ok-1', 'not-a-token')).rejects.toMatchObject({ data: { code: 'UNAUTHENTICATED' } });
    await expect(h.socket(alice, 'bad')).rejects.toMatchObject({ data: { code: 'VALIDATION' } });
    const refresh = jwt.sign({ userId: alice.id, type: 'refresh' }, JWT_SECRET, { expiresIn: '1h' });
    await expect(h.socket(alice, 'device-ok-1', refresh)).rejects.toMatchObject({ data: { code: 'UNAUTHENTICATED' } });
    const otherSecret = jwt.sign({ userId: alice.id, type: 'access' }, 'some-other-secret-value', { expiresIn: '1h' });
    await expect(h.socket(alice, 'device-ok-1', otherSecret)).rejects.toMatchObject({ data: { code: 'UNAUTHENTICATED' } });
    const expired = jwt.sign({ userId: alice.id, type: 'access', exp: Math.floor(Date.now() / 1000) - 10 }, JWT_SECRET);
    await expect(h.socket(alice, 'device-ok-1', expired)).rejects.toMatchObject({ data: { code: 'UNAUTHENTICATED', expired: true } });
  });

  it('rejects HTTP requests without a token or device id', async () => {
    const alice = await h.user();
    expect((await request(h.app.server).get('/api/conversations')).status).toBe(401);
    const res = await request(h.app.server).get('/api/conversations').set('Authorization', `Bearer ${alice.token}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });

  it('disconnects a socket when its token expires and accepts a refreshed token', async () => {
    const alice = await h.user(undefined, { expiresIn: '2s' });
    const socket = await h.socket(alice, 'device-expiry-1');
    const expired = next(socket, 'session:expired', 4000);
    await expect(expired).resolves.toEqual({ reason: 'token_expired' });

    const bob = await h.user(undefined, { expiresIn: '2s' });
    const s2 = await h.socket(bob, 'device-expiry-2');
    const fresh = jwt.sign({ userId: bob.id, type: 'access' }, JWT_SECRET, { expiresIn: '1h' });
    const ack = await emit(s2, 'auth:refresh', { token: fresh });
    expect(ack.ok).toBe(true);
    expect(await silent(s2, 'session:expired', 2600)).toBe(true);
    const stolen = jwt.sign({ userId: alice.id, type: 'access' }, JWT_SECRET, { expiresIn: '1h' });
    expect(await emit(s2, 'auth:refresh', { token: stolen })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
  });

  it('dev login is available only when explicitly enabled', async () => {
    const res = await request(h.app.server).post('/api/dev/login').send({ username: 'dev_tester' });
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('dev_tester');
    const again = await request(h.app.server).post('/api/dev/login').send({ username: 'dev_tester' });
    expect(again.body.user.id).toBe(res.body.user.id);
  });
});

describe('conversations and messages', () => {
  it('creates exactly one direct conversation per pair, from either side', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const results = await Promise.all([
      h.http(a).post('/api/conversations').send({ userId: b.id }),
      h.http(b).post('/api/conversations').send({ userId: a.id }),
      h.http(a).post('/api/conversations').send({ userId: b.id }),
    ]);
    const ids = new Set(results.map((r) => r.body.id));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(ids.size).toBe(1);
    expect(results[0]!.body.peer.id).toBe(b.id);
    expect(results[1]!.body.peer.id).toBe(a.id);
    expect((await h.http(a).post('/api/conversations').send({ userId: a.id })).body.error.code).toBe('VALIDATION');
  });

  it('sends with acknowledgement, deduplicates retries and delivers to every member device', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-phone-0001');
    const sa2 = await h.socket(a, 'a-tablet-001');
    const sb = await h.socket(b, 'b-phone-0001');

    const clientMessageId = uuid();
    const onB = next(sb, 'msg:new');
    const onA2 = next(sa2, 'msg:new');
    const first = await emit(sa, 'msg:send', { clientMessageId, conversationId, kind: 'text', body: '  hello  ' });
    expect(first).toMatchObject({ ok: true, data: { duplicate: false, message: { seq: 1, body: 'hello', senderId: a.id } } });
    expect((await onB).id).toBe((first as any).data.message.id);
    expect((await onA2).clientMessageId).toBe(clientMessageId);

    const quiet = silent(sb, 'msg:new');
    const retry = await emit(sa, 'msg:send', { clientMessageId, conversationId, kind: 'text', body: 'hello' });
    expect(retry).toMatchObject({ ok: true, data: { duplicate: true, message: { id: (first as any).data.message.id, seq: 1 } } });
    expect(await quiet).toBe(true);
    expect(await h.db('messages').where({ conversation_id: conversationId }).count('id as n').first()).toMatchObject({ n: '1' });
  });

  it('assigns gap-free, unique sequence numbers under concurrent sends', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-conc-0001');
    const sb = await h.socket(b, 'b-conc-0001');
    const acks = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: `a${i}` })),
      ...Array.from({ length: 10 }, (_, i) => emit(sb, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: `b${i}` })),
    ]);
    expect(acks.every((ack) => ack.ok)).toBe(true);
    const seqs = acks.map((ack: any) => ack.data.message.seq).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('paginates history backwards and forwards by sequence', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    for (let i = 1; i <= 7; i += 1) {
      await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: `m${i}` }).expect(201);
    }
    const latest = await h.http(b).get(`/api/conversations/${conversationId}/messages?limit=3`);
    expect(latest.body.items.map((m: any) => m.body)).toEqual(['m5', 'm6', 'm7']);
    expect(latest.body.hasMore).toBe(true);
    const older = await h.http(b).get(`/api/conversations/${conversationId}/messages?limit=3&beforeSeq=5`);
    expect(older.body.items.map((m: any) => m.seq)).toEqual([2, 3, 4]);
    const oldest = await h.http(b).get(`/api/conversations/${conversationId}/messages?limit=3&beforeSeq=2`);
    expect(oldest.body).toMatchObject({ hasMore: false });
    expect(oldest.body.items.map((m: any) => m.seq)).toEqual([1]);
    const newer = await h.http(b).get(`/api/conversations/${conversationId}/messages?limit=2&afterSeq=4`);
    expect(newer.body.items.map((m: any) => m.seq)).toEqual([5, 6]);
  });

  it('tracks unread counts and delivered/read receipts as watermarks', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-rcpt-0001');
    const sb = await h.socket(b, 'b-rcpt-0001');
    for (let i = 0; i < 3; i += 1) await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: `x${i}` });

    const inbox = await h.http(b).get('/api/conversations');
    const row = inbox.body.items.find((c: any) => c.id === conversationId);
    expect(row).toMatchObject({ unreadCount: 3, lastSeq: 3, lastMessage: { body: 'x2' }, peer: { id: a.id } });
    expect((await h.http(b).get('/api/messaging/settings')).body.unreadTotal).toBe(3);

    const delivered = next(sa, 'msg:receipt', 3000, (r: any) => r.userId === b.id && r.deliveredSeq === 3);
    expect(await emit(sb, 'msg:delivered', { conversationId, upToSeq: 3 })).toMatchObject({ ok: true, data: { deliveredSeq: 3, readSeq: 0 } });
    await delivered;

    const read = next(sa, 'msg:receipt', 3000, (r: any) => r.readSeq === 2);
    await emit(sb, 'msg:read', { conversationId, upToSeq: 2 });
    await read;
    const regress = await emit(sb, 'msg:read', { conversationId, upToSeq: 1 });
    expect(regress).toMatchObject({ ok: true, data: { readSeq: 2 } });
    const beyond = await emit(sb, 'msg:read', { conversationId, upToSeq: 999 });
    expect(beyond).toMatchObject({ ok: true, data: { readSeq: 3, deliveredSeq: 3 } });

    const after = (await h.http(b).get(`/api/conversations/${conversationId}`)).body;
    expect(after.unreadCount).toBe(0);
    const senderView = (await h.http(a).get(`/api/conversations/${conversationId}`)).body;
    expect(senderView).toMatchObject({ peerReadSeq: 3, peerDeliveredSeq: 3, unreadCount: 0 });
  });

  it('syncs a device that was offline using per-conversation cursors', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const known = await conversationBetween(h, a, b);
    const c = await h.user();
    const unknown = await conversationBetween(h, c, b);
    await h.http(a).post(`/api/conversations/${known}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'seen' });
    await h.http(a).post(`/api/conversations/${known}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'missed 1' });
    await h.http(a).post(`/api/conversations/${known}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'missed 2' });
    await h.http(c).post(`/api/conversations/${unknown}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'new chat' });

    const laptop = await h.socket(b, 'b-laptop-0001');
    const ack = await emit<any>(laptop, 'sync', { cursors: { [known]: 1 } });
    expect(ack.ok).toBe(true);
    const data = (ack as any).data;
    expect(data.changes).toHaveLength(1);
    expect(data.changes[0].messages.map((m: any) => m.body)).toEqual(['missed 1', 'missed 2']);
    expect(data.conversations.map((cv: any) => cv.id)).toEqual([unknown]);
  });

  it('forwards typing only to the peer and only within membership', async () => {
    const [a, b, outsider] = [await h.user(), await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-typing-001');
    const sb = await h.socket(b, 'b-typing-001');
    const so = await h.socket(outsider, 'o-typing-001');
    const typing = next(sb, 'typing');
    const selfQuiet = silent(sa, 'typing');
    expect(await emit(sa, 'typing', { conversationId, active: true })).toMatchObject({ ok: true });
    expect(await typing).toEqual({ conversationId, userId: a.id, active: true });
    expect(await selfQuiet).toBe(true);
    expect(await emit(so, 'typing', { conversationId, active: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('never exposes a conversation to non-members', async () => {
    const [a, b, outsider] = [await h.user(), await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const so = await h.socket(outsider, 'o-authz-0001');
    expect((await h.http(outsider).get(`/api/conversations/${conversationId}`)).status).toBe(404);
    expect((await h.http(outsider).get(`/api/conversations/${conversationId}/messages`)).status).toBe(404);
    expect(await emit(so, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'hi' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await emit(so, 'msg:read', { conversationId, upToSeq: 1 })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const watch = await emit<any>(so, 'presence:watch', { userIds: [a.id, b.id] });
    expect((watch as any).data.items).toEqual([]);
  });

  it('rejects reusing a clientMessageId in another conversation', async () => {
    const [a, b, c] = [await h.user(), await h.user(), await h.user()];
    const ab = await conversationBetween(h, a, b);
    const ac = await conversationBetween(h, a, c);
    const id = uuid();
    await h.http(a).post(`/api/conversations/${ab}/messages`).send({ clientMessageId: id, kind: 'text', body: 'one' }).expect(201);
    const res = await h.http(a).post(`/api/conversations/${ac}/messages`).send({ clientMessageId: id, kind: 'text', body: 'two' });
    expect(res.status).toBe(409);
  });

  it('validates input', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-valid-0001');
    expect(await emit(sa, 'msg:send', { clientMessageId: 'nope', conversationId, kind: 'text', body: 'x' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: '   ' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'x'.repeat(4001) })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'image' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    const bad = await h.http(a).post(`/api/conversations/${conversationId}/messages`).set('Content-Type', 'application/json').send('{"broken"');
    expect(bad.status).toBe(400);
  });

  it('lets the sender unsend, leaving a tombstone', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sb = await h.socket(b, 'b-unsend-001');
    const sent = await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'oops' });
    const messageId = sent.body.message.id;
    expect((await h.http(b).delete(`/api/messages/${messageId}`)).status).toBe(403);
    const deleted = next(sb, 'msg:deleted');
    expect((await h.http(a).delete(`/api/messages/${messageId}`)).status).toBe(204);
    expect(await deleted).toMatchObject({ messageId, seq: 1 });
    const history = await h.http(b).get(`/api/conversations/${conversationId}/messages`);
    expect(history.body.items[0]).toMatchObject({ id: messageId, body: null });
    expect(history.body.items[0].deletedAt).toBeTruthy();
  });

  it('hides a conversation for one member only and resurfaces it on new activity', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'old' });
    expect((await h.http(b).delete(`/api/conversations/${conversationId}`)).status).toBe(204);
    expect((await h.http(b).get('/api/conversations')).body.items.find((c: any) => c.id === conversationId)).toBeUndefined();
    expect((await h.http(a).get(`/api/conversations/${conversationId}/messages`)).body.items).toHaveLength(1);
    await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'new' });
    const back = (await h.http(b).get('/api/conversations')).body.items.find((c: any) => c.id === conversationId);
    expect(back).toMatchObject({ unreadCount: 1, lastMessage: { body: 'new' } });
    expect((await h.http(b).get(`/api/conversations/${conversationId}/messages`)).body.items.map((m: any) => m.body)).toEqual(['new']);
  });
});

describe('privacy, blocking and reporting', () => {
  it('enforces message privacy for new conversations only', async () => {
    const closed = await h.user(undefined, { privacy: 'nobody' });
    const followersOnly = await h.user(undefined, { privacy: 'following' });
    const [stranger, friend] = [await h.user(), await h.user()];
    expect((await h.http(stranger).post('/api/conversations').send({ userId: closed.id })).body.error.code).toBe('PRIVACY');
    expect((await h.http(stranger).post('/api/conversations').send({ userId: followersOnly.id })).body.error.code).toBe('PRIVACY');
    await h.db('follows').insert({ follower_id: followersOnly.id, following_id: friend.id });
    expect((await h.http(friend).post('/api/conversations').send({ userId: followersOnly.id })).status).toBe(200);

    const existing = await conversationBetween(h, stranger, friend);
    await h.http(friend).patch('/api/messaging/settings').send({ messagePrivacy: 'nobody' }).expect(200);
    const res = await h.http(stranger).post(`/api/conversations/${existing}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'still ok' });
    expect(res.status).toBe(201);
  });

  it('blocking stops messages, typing, presence and new conversations in both directions', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-block-0001');
    const sb = await h.socket(b, 'b-block-0001');
    expect((await emit<any>(sa, 'presence:watch', { userIds: [b.id] }) as any).data.items).toHaveLength(1);

    await h.http(b).post('/api/blocks').send({ userId: a.id }).expect(200);
    expect(await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'hi' })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(await emit(sb, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'hi' })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    const quiet = silent(sb, 'typing');
    expect(await emit(sa, 'typing', { conversationId, active: true })).toMatchObject({ ok: true, data: { delivered: false } });
    expect(await quiet).toBe(true);
    expect((await emit<any>(sa, 'presence:watch', { userIds: [b.id] }) as any).data.items).toEqual([]);
    expect((await h.http(a).post('/api/conversations').send({ userId: b.id })).body.error.code).toBe('BLOCKED');
    expect((await h.http(a).get('/api/contacts?q=' + b.username)).body.items).toEqual([]);
    expect((await h.http(b).get('/api/blocks')).body.items.map((u: any) => u.id)).toEqual([a.id]);

    await h.http(b).delete(`/api/blocks/${a.id}`).expect(204);
    expect(await emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'hi again' })).toMatchObject({ ok: true });
  });

  it('accepts reports only for things the reporter can see', async () => {
    const [a, b, outsider] = [await h.user(), await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sent = await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'text', body: 'spam' });
    const messageId = sent.body.message.id;
    const report = await h.http(b).post('/api/reports').send({ targetType: 'message', targetId: messageId, reason: 'spam' });
    expect(report.status).toBe(201);
    expect(await h.db('reports').where({ id: report.body.id }).first()).toMatchObject({ reported_user_id: a.id, status: 'open' });
    expect((await h.http(outsider).post('/api/reports').send({ targetType: 'message', targetId: messageId, reason: 'spam' })).status).toBe(404);
    expect((await h.http(a).post('/api/reports').send({ targetType: 'message', targetId: messageId, reason: 'spam' })).status).toBe(400);
    expect((await h.http(a).post('/api/reports').send({ targetType: 'user', targetId: b.id, reason: 'harassment', details: 'x' })).status).toBe(201);
  });
});

describe('presence', () => {
  it('reports online/offline transitions to authorized watchers', async () => {
    const [a, b] = [await h.user(), await h.user()];
    await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-pres-00001');
    const watch = await emit<any>(sa, 'presence:watch', { userIds: [b.id] });
    expect((watch as any).data.items).toEqual([{ userId: b.id, online: false, lastSeenAt: null }]);
    const online = next(sa, 'presence', 3000, (p: any) => p.userId === b.id && p.online);
    const sb = await h.socket(b, 'b-pres-00001');
    await online;
    const offline = next(sa, 'presence', 3000, (p: any) => p.userId === b.id && !p.online);
    sb.disconnect();
    const status = await offline;
    expect(status.lastSeenAt).toBeTruthy();
  });
});

describe('rate limits', () => {
  it('rejects bursts beyond the per-user send limit', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-rate-00001');
    const acks = await Promise.all(Array.from({ length: 25 }, () => emit(sa, 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'text', body: 'x' })));
    const limited = acks.filter((ack) => !ack.ok && ack.error.code === 'RATE_LIMITED');
    expect(acks.filter((ack) => ack.ok)).toHaveLength(20);
    expect(limited).toHaveLength(5);
    expect((limited[0] as any).error.details.retryAfterMs).toBeGreaterThan(0);
    await wait(10);
  });

  it('disconnects a socket that keeps hammering past its limits', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    const sa = await h.socket(a, 'a-abuse-00001');
    const throttled = next(sa, 'session:throttled', 5000);
    const disconnected = next(sa, 'disconnect', 5000);
    for (let i = 0; i < 40; i += 1) sa.emit('typing', { conversationId, active: true }, () => {});
    await throttled;
    await disconnected;
  });
});

it('logged no unexpected internal errors', () => {
  expect(silentLogger.errors).toEqual([]);
});
