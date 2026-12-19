import crypto from 'crypto';
import fs from 'fs';
import http2 from 'http2';
import type { ApnsConfig } from './config';

export type SendResult = { ok: boolean; unregistered?: boolean; error?: string };

export type ExpoMessage = {
  to: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  sound?: 'default' | null;
  badge?: number;
  channelId?: string;
  categoryId?: string;
  priority?: 'default' | 'normal' | 'high';
  ttl?: number;
  threadId?: string;
};

export interface PushProviders {
  expo(messages: ExpoMessage[]): Promise<SendResult[]>;
  apnsVoip?(deviceToken: string, payload: Record<string, unknown>, opts: { id: string; expiresAt: number }): Promise<SendResult>;
  fcmData?(token: string, data: Record<string, string>, ttlSeconds: number): Promise<SendResult>;
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

export class ExpoPushClient {
  constructor(private accessToken?: string, private endpoint = 'https://exp.host/--/api/v2/push/send') {}

  async send(messages: ExpoMessage[]): Promise<SendResult[]> {
    const results: SendResult[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
      if (this.accessToken) headers.authorization = `Bearer ${this.accessToken}`;
      try {
        const response = await fetch(this.endpoint, { method: 'POST', headers, body: JSON.stringify(chunk), signal: AbortSignal.timeout(10_000) });
        if (!response.ok) {
          results.push(...chunk.map(() => ({ ok: false, error: `http_${response.status}` })));
          continue;
        }
        const json = (await response.json()) as { data?: Array<{ status: string; details?: { error?: string } }> };
        const tickets = json.data ?? [];
        chunk.forEach((_, index) => {
          const ticket = tickets[index];
          if (ticket?.status === 'ok') results.push({ ok: true });
          else results.push({ ok: false, unregistered: ticket?.details?.error === 'DeviceNotRegistered', error: ticket?.details?.error ?? 'unknown' });
        });
      } catch (error) {
        results.push(...chunk.map(() => ({ ok: false, error: (error as Error).name })));
      }
    }
    return results;
  }
}

/** APNs over HTTP/2 with a token-based (ES256 .p8) provider credential. */
export class ApnsClient {
  private session?: http2.ClientHttp2Session;
  private jwt?: { token: string; issuedAt: number };
  private key?: crypto.KeyObject;

  constructor(private config: ApnsConfig) {}

  private host() {
    return this.config.production ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
  }

  private providerToken(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwt.issuedAt < 50 * 60) return this.jwt.token;
    this.key ??= crypto.createPrivateKey(fs.readFileSync(this.config.keyPath));
    const header = base64url(JSON.stringify({ alg: 'ES256', kid: this.config.keyId }));
    const claims = base64url(JSON.stringify({ iss: this.config.teamId, iat: now }));
    const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
    this.jwt = { token: `${header}.${claims}.${base64url(signature)}`, issuedAt: now };
    return this.jwt.token;
  }

  private connect(): http2.ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    this.session = http2.connect(this.host());
    this.session.on('error', () => this.session?.destroy());
    this.session.on('goaway', () => this.session?.close());
    this.session.unref();
    return this.session;
  }

  sendVoip(deviceToken: string, payload: Record<string, unknown>, opts: { id: string; expiresAt: number }): Promise<SendResult> {
    return new Promise((resolve) => {
      let request: http2.ClientHttp2Stream;
      try {
        request = this.connect().request({
          ':method': 'POST',
          ':path': `/3/device/${deviceToken}`,
          authorization: `bearer ${this.providerToken()}`,
          'apns-topic': `${this.config.bundleId}.voip`,
          'apns-push-type': 'voip',
          'apns-priority': '10',
          'apns-expiration': String(Math.floor(opts.expiresAt / 1000)),
          'apns-id': opts.id,
          'content-type': 'application/json',
        });
      } catch (error) {
        resolve({ ok: false, error: (error as Error).message });
        return;
      }
      let status = 0;
      let body = '';
      request.setTimeout(10_000, () => request.close(http2.constants.NGHTTP2_CANCEL));
      request.on('response', (headers) => { status = Number(headers[':status']); });
      request.on('data', (chunk) => { body += chunk; });
      request.on('error', (error) => resolve({ ok: false, error: error.message }));
      request.on('close', () => {
        if (status === 200) return resolve({ ok: true });
        let reason = '';
        try { reason = JSON.parse(body).reason ?? ''; } catch { /* empty body */ }
        if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') this.jwt = undefined;
        resolve({ ok: false, unregistered: status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered', error: reason || `http_${status || 'closed'}` });
      });
      request.end(JSON.stringify(payload));
    });
  }

  close() {
    this.session?.close();
  }
}

type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri?: string };

/** FCM HTTP v1 with an OAuth2 access token minted from a service account (RS256 JWT bearer grant). */
export class FcmClient {
  private account?: ServiceAccount;
  private token?: { value: string; expiresAt: number };

  constructor(private serviceAccountPath: string) {}

  private load(): ServiceAccount {
    this.account ??= JSON.parse(fs.readFileSync(this.serviceAccountPath, 'utf8')) as ServiceAccount;
    return this.account;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;
    const account = this.load();
    const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    }));
    const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), account.private_key);
    const response = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${base64url(signature)}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`fcm_oauth_${response.status}`);
    const json = (await response.json()) as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return this.token.value;
  }

  async sendData(token: string, data: Record<string, string>, ttlSeconds: number): Promise<SendResult> {
    try {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${this.load().project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: `${ttlSeconds}s` } } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return { ok: true };
      const json = (await response.json().catch(() => ({}))) as { error?: { status?: string; details?: Array<{ errorCode?: string }> } };
      const code = json.error?.details?.find((d) => d.errorCode)?.errorCode ?? json.error?.status ?? `http_${response.status}`;
      return { ok: false, unregistered: code === 'UNREGISTERED' || response.status === 404, error: code };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
}
