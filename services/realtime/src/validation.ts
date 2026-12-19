import { z } from 'zod';
import { AppError } from './errors';

export const uuid = z.string().uuid();
const seq = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const MEDIA_MIME = {
  image: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif'],
  video: ['video/mp4', 'video/quicktime'],
  audio: ['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/mpeg'],
} as const;

export const MEDIA_MAX_BYTES = { image: 15 * 1024 * 1024, video: 100 * 1024 * 1024, audio: 20 * 1024 * 1024 } as const;

export type MediaKind = keyof typeof MEDIA_MIME;

export function mediaKindFor(mime: string): MediaKind | null {
  for (const kind of Object.keys(MEDIA_MIME) as MediaKind[]) {
    if ((MEDIA_MIME[kind] as readonly string[]).includes(mime)) return kind;
  }
  return null;
}

export const mediaRef = z.object({
  key: z.string().min(10).max(300).regex(/^chat\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/),
  width: z.number().int().positive().max(20000).optional(),
  height: z.number().int().positive().max(20000).optional(),
  durationMs: z.number().int().positive().max(60 * 60 * 1000).optional(),
});

export const sendMessage = z.object({
  clientMessageId: uuid,
  conversationId: uuid,
  kind: z.enum(['text', 'image', 'video', 'audio']),
  body: z.string().max(4000).optional(),
  media: mediaRef.optional(),
  replyToId: uuid.optional(),
}).superRefine((value, ctx) => {
  const body = value.body?.trim();
  if (value.kind === 'text' && !body) ctx.addIssue({ code: 'custom', message: 'Text messages need a body.', path: ['body'] });
  if (value.kind !== 'text' && !value.media) ctx.addIssue({ code: 'custom', message: 'Media messages need media.', path: ['media'] });
  if (value.kind === 'text' && value.media) ctx.addIssue({ code: 'custom', message: 'Text messages cannot carry media.', path: ['media'] });
});

export const sendMessageBody = z.object({
  clientMessageId: uuid,
  kind: z.enum(['text', 'image', 'video', 'audio']),
  body: z.string().max(4000).optional(),
  media: mediaRef.optional(),
  replyToId: uuid.optional(),
});

export const receipt = z.object({ conversationId: uuid, upToSeq: seq });
export const typing = z.object({ conversationId: uuid, active: z.boolean() });
export const sync = z.object({ cursors: z.record(uuid, seq).default({}), limit: z.number().int().min(1).max(200).default(100) });
export const presenceWatch = z.object({ userIds: z.array(uuid).max(200) });
export const createConversation = z.object({ userId: uuid });
export const listMessagesQuery = z.object({
  beforeSeq: seq.optional(),
  afterSeq: seq.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});
export const listQuery = z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(50).default(30) });
export const contactsQuery = z.object({ q: z.string().trim().max(50).default(''), limit: z.coerce.number().int().min(1).max(30).default(20) });

export const uploadUrl = z.object({
  conversationId: uuid,
  mime: z.string().max(100),
  size: z.number().int().positive(),
});

export const block = z.object({ userId: uuid });
export const report = z.object({
  targetType: z.enum(['user', 'message', 'call']),
  targetId: uuid,
  reason: z.enum(['spam', 'harassment', 'hate', 'nudity', 'violence', 'scam', 'self_harm', 'other']),
  details: z.string().trim().max(1000).optional(),
});

export const device = z.object({
  platform: z.enum(['ios', 'android', 'web']),
  expoPushToken: z.string().regex(/^(ExponentPushToken|ExpoPushToken)\[[^\]]{10,200}\]$/).optional(),
  voipToken: z.string().regex(/^[0-9a-fA-F]{32,200}$/).optional(),
  fcmToken: z.string().min(20).max(4096).optional(),
  appVersion: z.string().max(32).optional(),
});

export const devLogin = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,30}$/),
  name: z.string().trim().min(1).max(60).optional(),
});

export const mute = z.object({ mutedUntil: z.string().datetime({ offset: true }).nullable() });
export const settings = z.object({ messagePrivacy: z.enum(['everyone', 'following', 'nobody']) });
export const presenceQuery = z.object({ userIds: z.string().max(200 * 37).transform((v) => v.split(',').filter(Boolean)).pipe(z.array(uuid).max(200)) });
export const mediaUrlQuery = z.object({ key: mediaRef.shape.key });
export const authRefresh = z.object({ token: z.string().min(10).max(4096) });

export const callInvite = z.object({ callId: uuid, calleeId: uuid, media: z.enum(['audio', 'video']) });
export const callRef = z.object({ callId: uuid });
export const callEnd = z.object({ callId: uuid, reason: z.enum(['completed', 'failed']).optional() });
export const callSignal = z.object({
  callId: uuid,
  type: z.enum(['offer', 'answer', 'candidate', 'restart-request', 'media-state']),
  payload: z.unknown(),
}).superRefine((value, ctx) => {
  const size = JSON.stringify(value.payload ?? null).length;
  const max = value.type === 'offer' || value.type === 'answer' ? 32_000 : 4_000;
  if (size > max) ctx.addIssue({ code: 'custom', message: 'Signal payload too large.', path: ['payload'] });
});

export function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AppError('VALIDATION', issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : 'Invalid input.');
  }
  return result.data;
}
