import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Config } from './config';
import { AppError } from './errors';
import { MEDIA_MAX_BYTES, mediaKindFor, type MediaKind } from './validation';

export type StoredMedia = { key: string; mime: string; size: number; width?: number; height?: number; durationMs?: number };
export type MediaDto = StoredMedia & { url: string; urlExpiresAt: string };
export type UploadTicket = { key: string; uploadUrl: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string };

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
};

interface MediaStore {
  presignPut(key: string, mime: string, size: number, ttlSeconds: number): Promise<string>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
  head(key: string): Promise<{ size: number; mime?: string } | null>;
  remove(key: string): Promise<void>;
}

/** Development storage on local disk, with HMAC-signed, expiring URLs served by this service. */
export class LocalMediaStore implements MediaStore {
  readonly root: string;

  constructor(dir: string, private publicUrl: string, private secret: string) {
    this.root = path.resolve(dir);
    fs.mkdirSync(this.root, { recursive: true });
  }

  sign(claims: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const mac = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  verify(token: string, op: 'put' | 'get'): { key: string; mime?: string; size?: number } {
    const [body, mac] = token.split('.');
    if (!body || !mac) throw new AppError('FORBIDDEN', 'Invalid media link.');
    const expected = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new AppError('FORBIDDEN', 'Invalid media link.');
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (claims.op !== op || typeof claims.key !== 'string' || Date.now() > Number(claims.exp)) {
      throw new AppError('FORBIDDEN', 'This media link has expired.');
    }
    return claims;
  }

  filePath(key: string): string {
    const resolved = path.resolve(this.root, key);
    if (!resolved.startsWith(this.root + path.sep)) throw new AppError('FORBIDDEN', 'Invalid media key.');
    return resolved;
  }

  async presignPut(key: string, mime: string, size: number, ttlSeconds: number) {
    const token = this.sign({ op: 'put', key, mime, size, exp: Date.now() + ttlSeconds * 1000 });
    return `${this.publicUrl}/api/chat-media/local/upload?token=${encodeURIComponent(token)}`;
  }

  async presignGet(key: string, ttlSeconds: number) {
    const token = this.sign({ op: 'get', key, exp: Date.now() + ttlSeconds * 1000 });
    return `${this.publicUrl}/api/chat-media/local/file?token=${encodeURIComponent(token)}`;
  }

  async head(key: string) {
    try {
      const stat = await fs.promises.stat(this.filePath(key));
      const meta = JSON.parse(await fs.promises.readFile(`${this.filePath(key)}.meta.json`, 'utf8'));
      return { size: stat.size, mime: meta.mime as string };
    } catch {
      return null;
    }
  }

  async remove(key: string) {
    await fs.promises.rm(this.filePath(key), { force: true });
    await fs.promises.rm(`${this.filePath(key)}.meta.json`, { force: true });
  }
}

export class S3MediaStore implements MediaStore {
  private client: any;
  private sdk: any;
  private presigner: any;

  constructor(private bucket: string, region?: string) {
    // Loaded lazily so development without AWS credentials never touches the SDK.
    this.sdk = require('@aws-sdk/client-s3');
    this.presigner = require('@aws-sdk/s3-request-presigner');
    this.client = new this.sdk.S3Client(region ? { region } : {});
  }

  presignPut(key: string, mime: string, size: number, ttlSeconds: number) {
    const command = new this.sdk.PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: mime,
      ContentLength: size,
      ServerSideEncryption: 'AES256',
    });
    return this.presigner.getSignedUrl(this.client, command, { expiresIn: ttlSeconds });
  }

  presignGet(key: string, ttlSeconds: number) {
    return this.presigner.getSignedUrl(this.client, new this.sdk.GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async head(key: string) {
    try {
      const out = await this.client.send(new this.sdk.HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(out.ContentLength || 0), mime: out.ContentType };
    } catch (error: any) {
      if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') return null;
      throw error;
    }
  }

  async remove(key: string) {
    await this.client.send(new this.sdk.DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

export class Media {
  readonly store: MediaStore;

  constructor(private config: Config) {
    this.store = config.media.driver === 's3'
      ? new S3MediaStore(config.media.bucket!, config.media.region)
      : new LocalMediaStore(config.media.localDir, config.publicUrl, config.media.signingSecret);
  }

  static conversationOf(key: string): string | null {
    return key.match(/^chat\/([0-9a-f-]{36})\//)?.[1] ?? null;
  }

  async createUpload(conversationId: string, mime: string, size: number): Promise<UploadTicket> {
    const kind = mediaKindFor(mime);
    if (!kind) throw new AppError('VALIDATION', 'This file type is not supported.');
    if (size > MEDIA_MAX_BYTES[kind]) {
      throw new AppError('VALIDATION', `${kind[0]!.toUpperCase()}${kind.slice(1)} files must be under ${Math.round(MEDIA_MAX_BYTES[kind] / 1024 / 1024)} MB.`);
    }
    const key = `chat/${conversationId}/${randomUUID()}.${EXTENSIONS[mime]}`;
    const ttl = 15 * 60;
    return {
      key,
      uploadUrl: await this.store.presignPut(key, mime, size, ttl),
      method: 'PUT',
      headers: { 'Content-Type': mime },
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
  }

  /** Confirms the object was uploaded and matches the message kind before a message references it. */
  async confirm(ref: { key: string; width?: number | undefined; height?: number | undefined; durationMs?: number | undefined }, kind: MediaKind): Promise<StoredMedia> {
    const head = await this.store.head(ref.key);
    if (!head) throw new AppError('VALIDATION', 'The attachment has not finished uploading.');
    const mime = head.mime || '';
    if (mediaKindFor(mime) !== kind) throw new AppError('VALIDATION', 'The attachment type does not match the message.');
    if (head.size > MEDIA_MAX_BYTES[kind]) throw new AppError('VALIDATION', 'The attachment is too large.');
    const stored: StoredMedia = { key: ref.key, mime, size: head.size };
    if (ref.width) stored.width = ref.width;
    if (ref.height) stored.height = ref.height;
    if (ref.durationMs) stored.durationMs = ref.durationMs;
    return stored;
  }

  async toDto(media: StoredMedia): Promise<MediaDto> {
    const ttl = this.config.media.urlTtlSeconds;
    return { ...media, url: await this.store.presignGet(media.key, ttl), urlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  }
}
