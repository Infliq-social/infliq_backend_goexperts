import request from 'supertest';
import { conversationBetween, emit, silentLogger, startHarness, uuid, type Harness } from './harness';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 7), Buffer.from([0xff, 0xd9])]);

function pathOf(url: string) {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

describe('media messages', () => {
  it('uploads through a signed ticket, sends an image message and serves it to members only', async () => {
    const [a, b, outsider] = [await h.user(), await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);

    const ticket = await h.http(a).post('/api/chat-media/upload-url').send({ conversationId, mime: 'image/jpeg', size: JPEG.length });
    expect(ticket.status).toBe(200);
    expect(ticket.body.key).toMatch(new RegExp(`^chat/${conversationId}/[0-9a-f-]{36}\\.jpg$`));

    const early = await emit(await h.socket(a, 'a-media-0001'), 'msg:send', { clientMessageId: uuid(), conversationId, kind: 'image', media: { key: ticket.body.key } });
    expect(early).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });

    const put = await request(h.app.server).put(pathOf(ticket.body.uploadUrl)).set('Content-Type', 'image/jpeg').send(JPEG);
    expect(put.status).toBe(200);
    const reuse = await request(h.app.server).put(pathOf(ticket.body.uploadUrl)).set('Content-Type', 'image/jpeg').send(JPEG);
    expect(reuse.status).toBe(409);

    const sent = await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({
      clientMessageId: uuid(),
      kind: 'image',
      media: { key: ticket.body.key, width: 640, height: 480 },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.message.media).toMatchObject({ key: ticket.body.key, mime: 'image/jpeg', size: JPEG.length, width: 640, height: 480 });

    const history = await h.http(b).get(`/api/conversations/${conversationId}/messages`);
    const url = history.body.items[0].media.url as string;
    const file = await request(h.app.server).get(pathOf(url)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('image/jpeg');
    expect(Buffer.compare(file.body as Buffer, JPEG)).toBe(0);

    const range = await request(h.app.server).get(pathOf(url)).set('Range', 'bytes=0-3');
    expect(range.status).toBe(206);
    expect(range.headers['content-range']).toBe(`bytes 0-3/${JPEG.length}`);

    const fresh = await h.http(b).get(`/api/chat-media/url?key=${encodeURIComponent(ticket.body.key)}`);
    expect(fresh.status).toBe(200);
    expect((await h.http(outsider).get(`/api/chat-media/url?key=${encodeURIComponent(ticket.body.key)}`)).status).toBe(404);
    expect((await h.http(outsider).post('/api/chat-media/upload-url').send({ conversationId, mime: 'image/jpeg', size: 10 })).status).toBe(404);

    const tampered = url.replace(/token=([^.]+)\./, (_m, body) => `token=${body}x.`);
    expect((await request(h.app.server).get(pathOf(tampered))).status).toBe(403);

    await h.http(a).delete(`/api/messages/${sent.body.message.id}`).expect(204);
    expect((await request(h.app.server).get(pathOf(url))).status).toBe(404);
    expect((await h.http(b).get(`/api/chat-media/url?key=${encodeURIComponent(ticket.body.key)}`)).status).toBe(404);
  });

  it('rejects unsupported types, oversize files and mismatched uploads', async () => {
    const [a, b] = [await h.user(), await h.user()];
    const conversationId = await conversationBetween(h, a, b);
    expect((await h.http(a).post('/api/chat-media/upload-url').send({ conversationId, mime: 'application/pdf', size: 100 })).status).toBe(400);
    expect((await h.http(a).post('/api/chat-media/upload-url').send({ conversationId, mime: 'image/png', size: 16 * 1024 * 1024 })).status).toBe(400);

    const ticket = await h.http(a).post('/api/chat-media/upload-url').send({ conversationId, mime: 'image/jpeg', size: JPEG.length });
    expect((await request(h.app.server).put(pathOf(ticket.body.uploadUrl)).set('Content-Type', 'image/png').send(JPEG)).status).toBe(400);
    expect((await request(h.app.server).put(pathOf(ticket.body.uploadUrl)).set('Content-Type', 'image/jpeg').send(Buffer.concat([JPEG, JPEG]))).status).toBe(400);
    await request(h.app.server).put(pathOf(ticket.body.uploadUrl)).set('Content-Type', 'image/jpeg').send(JPEG).expect(200);

    const wrongKind = await h.http(a).post(`/api/conversations/${conversationId}/messages`).send({ clientMessageId: uuid(), kind: 'video', media: { key: ticket.body.key } });
    expect(wrongKind.status).toBe(400);

    const other = await h.user();
    const otherConversation = await conversationBetween(h, a, other);
    const crossPost = await h.http(a).post(`/api/conversations/${otherConversation}/messages`).send({ clientMessageId: uuid(), kind: 'image', media: { key: ticket.body.key } });
    expect(crossPost.status).toBe(400);
  });

  it('logged no unexpected internal errors', () => {
    expect(silentLogger.errors).toEqual([]);
  });
});
