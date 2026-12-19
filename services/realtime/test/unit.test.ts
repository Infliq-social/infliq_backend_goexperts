import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { signAccessToken, verifyAccessToken } from '../src/auth';
import { loadConfig } from '../src/config';
import { createLogger } from '../src/logger';
import { turnCredentials } from '../src/turn';

const SECRET = 'unit-secret-0123456789abcdefghij';

describe('config', () => {
  it('requires a strong JWT secret and refuses unsafe production settings', () => {
    expect(() => loadConfig({})).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ JWT_SECRET: SECRET, NODE_ENV: 'production', ALLOW_DEV_TOKENS: 'true', MEDIA_DRIVER: 's3', S3_BUCKET: 'b' })).toThrow(/ALLOW_DEV_TOKENS/);
    expect(() => loadConfig({ JWT_SECRET: 'your-placeholder-secret-value-32chars', NODE_ENV: 'production', MEDIA_DRIVER: 's3', S3_BUCKET: 'b' })).toThrow(/placeholder/);
    expect(() => loadConfig({ JWT_SECRET: SECRET, NODE_ENV: 'production' })).toThrow(/MEDIA_DRIVER=s3/);
    expect(() => loadConfig({ JWT_SECRET: SECRET, MEDIA_DRIVER: 's3' })).toThrow(/S3_BUCKET/);
    const config = loadConfig({ JWT_SECRET: SECRET, NODE_ENV: 'production', MEDIA_DRIVER: 's3', S3_BUCKET: 'bucket' });
    expect(config).toMatchObject({ env: 'production', port: 3005, allowDevTokens: false, media: { driver: 's3', bucket: 'bucket' } });
  });
});

describe('access tokens', () => {
  const userId = crypto.randomUUID();

  it('accepts auth-service style tokens and rejects everything else', () => {
    expect(verifyAccessToken(signAccessToken(SECRET, { userId, username: 'a' }, '5m'), SECRET)).toMatchObject({ userId, username: 'a' });
    expect(verifyAccessToken(jwt.sign({ sub: userId }, SECRET, { expiresIn: '5m' }), SECRET).userId).toBe(userId);
    expect(() => verifyAccessToken(jwt.sign({ userId, type: 'refresh' }, SECRET), SECRET)).toThrow(/Refresh/);
    expect(() => verifyAccessToken(jwt.sign({ userId: 'mock-user-1' }, SECRET), SECRET)).toThrow();
    expect(() => verifyAccessToken(jwt.sign({ userId }, SECRET, { algorithm: 'HS512' }), SECRET)).toThrow();
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ userId })).toString('base64url')}.`;
    expect(() => verifyAccessToken(none, SECRET)).toThrow();
  });

  it('works with the shared auth utility after the expiresIn fix', () => {
    process.env.JWT_SECRET = SECRET;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { JWTUtil } = require('../../../shared/utils');
    const token = JWTUtil.generateToken({ userId, username: 'shared', email: 'x@y.z', exp: 1, iat: 1 });
    const decoded = verifyAccessToken(token, SECRET);
    expect(decoded.userId).toBe(userId);
    expect(decoded.expiresAt! - Date.now()).toBeGreaterThan(60_000);
    const refresh = JWTUtil.generateRefreshToken({ userId });
    expect(() => verifyAccessToken(refresh, SECRET)).toThrow();
  });
});

describe('logger', () => {
  it('redacts message bodies, tokens and SDP', () => {
    const lines: string[] = [];
    const log = createLogger('debug', { log: (l: string) => lines.push(l), warn: (l: string) => lines.push(l), error: (l: string) => lines.push(l) } as any);
    log.info('x', { body: 'secret text', token: 'abc', sdp: 'v=0', candidate: 'c', callId: 'keep' });
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({ body: '[redacted]', token: '[redacted]', sdp: '[redacted]', candidate: '[redacted]', callId: 'keep' });
  });
});

describe('turn credentials', () => {
  it('issues coturn REST credentials only when a secret and TURN URLs are configured', () => {
    const noRelay = turnCredentials({ urls: [], stunUrls: ['stun:s:3478'], ttlSeconds: 600 }, 'u');
    expect(noRelay).toMatchObject({ relay: false, iceServers: [{ urls: ['stun:s:3478'] }] });
    const now = Date.UTC(2026, 0, 1);
    const relay = turnCredentials({ secret: 's3cret', urls: ['turn:t:3478'], stunUrls: [], ttlSeconds: 600 }, 'user-1', now);
    const server = relay.iceServers[0]!;
    expect(server.username).toBe(`${now / 1000 + 600}:user-1`);
    expect(server.credential).toBe(crypto.createHmac('sha1', 's3cret').update(server.username!).digest('base64'));
  });
});
