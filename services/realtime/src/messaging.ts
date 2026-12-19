import type { Knex } from 'knex';
import type Redis from 'ioredis';
import { AppError } from './errors';
import type { Bus } from './bus';
import { Media, type MediaDto, type StoredMedia } from './media';
import type { Metrics } from './metrics';
import type { Profile, Users } from './users';
import type { MediaKind } from './validation';

export type MessageKind = 'text' | 'image' | 'video' | 'audio' | 'system' | 'call';

export type MessageDto = {
  id: string;
  conversationId: string;
  seq: number;
  senderId: string;
  clientMessageId: string;
  kind: MessageKind;
  body: string | null;
  media: MediaDto | null;
  call: Record<string, unknown> | null;
  replyToId: string | null;
  createdAt: string;
  deletedAt: string | null;
};

export type ConversationDto = {
  id: string;
  type: 'direct';
  peer: Profile | null;
  lastSeq: number;
  lastMessage: MessageDto | null;
  lastMessageAt: string | null;
  unreadCount: number;
  myReadSeq: number;
  peerReadSeq: number;
  peerDeliveredSeq: number;
  mutedUntil: string | null;
};

type MessageRow = {
  id: string;
  conversation_id: string;
  seq: string | number;
  sender_id: string;
  client_message_id: string;
  kind: MessageKind;
  body: string | null;
  media: any;
  reply_to_id: string | null;
  created_at: Date | string;
  deleted_at: Date | string | null;
};

const MEMBERS_TTL_SECONDS = 3600;
const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

export function directKey(a: string, b: string): string {
  return [a, b].sort().join(':');
}

export class Messaging {
  constructor(
    private db: Knex,
    private redis: Redis,
    private users: Users,
    private media: Media,
    private bus: Bus,
    private metrics: Metrics,
    private onMessage: (message: MessageDto, recipients: string[]) => void = () => {},
  ) {}

  async toDto(row: MessageRow): Promise<MessageDto> {
    const deleted = !!row.deleted_at;
    const media = !deleted && row.media && row.kind !== 'call' ? await this.media.toDto(row.media as StoredMedia) : null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      seq: Number(row.seq),
      senderId: row.sender_id,
      clientMessageId: row.client_message_id,
      kind: row.kind,
      body: deleted ? null : row.body,
      media,
      call: row.kind === 'call' ? (row.media as Record<string, unknown>) : null,
      replyToId: row.reply_to_id,
      createdAt: iso(row.created_at)!,
      deletedAt: iso(row.deleted_at),
    };
  }

  /** Member user ids, cached in Redis. Direct conversation membership never changes. */
  async members(conversationId: string): Promise<string[]> {
    const cacheKey = `conv:${conversationId}:members`;
    const cached = await this.redis.smembers(cacheKey).catch(() => [] as string[]);
    if (cached.length) return cached;
    const rows = await this.db('conversation_members').where({ conversation_id: conversationId }).select('user_id');
    const ids = rows.map((row: { user_id: string }) => row.user_id);
    if (ids.length) {
      await this.redis.multi().sadd(cacheKey, ...ids).expire(cacheKey, MEMBERS_TTL_SECONDS).exec().catch(() => {});
    }
    return ids;
  }

  async assertMember(conversationId: string, userId: string): Promise<string[]> {
    const members = await this.members(conversationId);
    if (!members.includes(userId)) throw new AppError('NOT_FOUND', 'Conversation not found.');
    return members;
  }

  peerOf(members: string[], userId: string): string | null {
    return members.find((id) => id !== userId) ?? null;
  }

  async getOrCreateDirect(userId: string, otherUserId: string): Promise<ConversationDto> {
    const key = directKey(userId, otherUserId);
    const existing = await this.db('conversations').where({ direct_key: key }).first('id');
    await this.users.assertCanReach(userId, otherUserId, !!existing);
    let conversationId = existing?.id as string | undefined;
    if (!conversationId) {
      conversationId = await this.db.transaction(async (trx) => {
        const inserted = await trx('conversations')
          .insert({ type: 'direct', direct_key: key, created_by: userId })
          .onConflict('direct_key')
          .ignore()
          .returning('id');
        const id = inserted[0]?.id ?? (await trx('conversations').where({ direct_key: key }).first('id')).id;
        await trx('conversation_members')
          .insert([{ conversation_id: id, user_id: userId }, { conversation_id: id, user_id: otherUserId }])
          .onConflict(['conversation_id', 'user_id'])
          .ignore();
        return id as string;
      });
    }
    await this.db('conversation_members').where({ conversation_id: conversationId, user_id: userId }).update({ hidden_at: null });
    const conversation = await this.getConversation(userId, conversationId);
    return conversation;
  }

  private conversationQuery(userId: string) {
    const db = this.db;
    return db('conversation_members as me')
      .join('conversations as c', 'c.id', 'me.conversation_id')
      .leftJoin('conversation_members as peer', function joinPeer() {
        this.on('peer.conversation_id', '=', 'me.conversation_id').andOn('peer.user_id', '<>', 'me.user_id');
      })
      .leftJoin('users as u', 'u.id', 'peer.user_id')
      .leftJoin('messages as lm', function joinLast() {
        this.on('lm.conversation_id', '=', 'c.id').andOn('lm.seq', '=', 'c.last_seq');
      })
      .where('me.user_id', userId)
      .select(
        'c.id', 'c.last_seq', 'c.last_message_at',
        'me.last_read_seq', 'me.cleared_before_seq', 'me.muted_until',
        'peer.user_id as peer_id', 'peer.last_read_seq as peer_read_seq', 'peer.last_delivered_seq as peer_delivered_seq',
        'u.username as peer_username', 'u.name as peer_name', 'u.avatar as peer_avatar', 'u.is_verified as peer_verified',
        'lm.id as lm_id', 'lm.seq as lm_seq', 'lm.sender_id as lm_sender_id', 'lm.client_message_id as lm_client_message_id',
        'lm.kind as lm_kind', 'lm.body as lm_body', 'lm.media as lm_media', 'lm.reply_to_id as lm_reply_to_id',
        'lm.created_at as lm_created_at', 'lm.deleted_at as lm_deleted_at',
        db.raw(`(SELECT count(*) FROM messages um
                 WHERE um.conversation_id = c.id AND um.seq > GREATEST(me.last_read_seq, me.cleared_before_seq)
                   AND um.sender_id <> me.user_id AND um.deleted_at IS NULL) AS unread_count`),
      );
  }

  private async rowToConversation(row: any): Promise<ConversationDto> {
    const lastVisible = row.lm_id && Number(row.lm_seq) > Number(row.cleared_before_seq);
    return {
      id: row.id,
      type: 'direct',
      peer: row.peer_id
        ? { id: row.peer_id, username: row.peer_username, name: row.peer_name, avatar: row.peer_avatar ?? null, isVerified: !!row.peer_verified }
        : null,
      lastSeq: Number(row.last_seq),
      lastMessage: lastVisible
        ? await this.toDto({
          id: row.lm_id,
          conversation_id: row.id,
          seq: row.lm_seq,
          sender_id: row.lm_sender_id,
          client_message_id: row.lm_client_message_id,
          kind: row.lm_kind,
          body: row.lm_body,
          media: row.lm_media,
          reply_to_id: row.lm_reply_to_id,
          created_at: row.lm_created_at,
          deleted_at: row.lm_deleted_at,
        })
        : null,
      lastMessageAt: iso(row.last_message_at),
      unreadCount: Number(row.unread_count),
      myReadSeq: Number(row.last_read_seq),
      peerReadSeq: Number(row.peer_read_seq ?? 0),
      peerDeliveredSeq: Number(row.peer_delivered_seq ?? 0),
      mutedUntil: iso(row.muted_until),
    };
  }

  async getConversation(userId: string, conversationId: string): Promise<ConversationDto> {
    const row = await this.conversationQuery(userId).andWhere('c.id', conversationId).first();
    if (!row) throw new AppError('NOT_FOUND', 'Conversation not found.');
    return this.rowToConversation(row);
  }

  /** Newest activity first. Cursor is "<lastMessageAt ISO>|<id>". */
  async listConversations(userId: string, limit: number, cursor?: string) {
    const query = this.conversationQuery(userId)
      .whereNull('me.hidden_at')
      .whereNotNull('c.last_message_at')
      .orderBy([{ column: 'c.last_message_at', order: 'desc' }, { column: 'c.id', order: 'desc' }])
      .limit(limit + 1);
    if (cursor) {
      const [at, id] = cursor.split('|');
      if (!at || !id || Number.isNaN(Date.parse(at))) throw new AppError('VALIDATION', 'Invalid cursor.');
      query.andWhere((w) => w.where('c.last_message_at', '<', at).orWhere((x) => x.where('c.last_message_at', '=', at).andWhere('c.id', '<', id)));
    }
    const rows = await query;
    const page = rows.slice(0, limit);
    const items = await Promise.all(page.map((row: any) => this.rowToConversation(row)));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? `${last.lastMessageAt}|${last.id}` : null };
  }

  async listMessages(userId: string, conversationId: string, opts: { beforeSeq?: number | undefined; afterSeq?: number | undefined; limit: number }) {
    await this.assertMember(conversationId, userId);
    const me = await this.db('conversation_members').where({ conversation_id: conversationId, user_id: userId }).first('cleared_before_seq');
    const floor = Number(me?.cleared_before_seq ?? 0);
    const query = this.db('messages').where('conversation_id', conversationId).andWhere('seq', '>', Math.max(floor, opts.afterSeq ?? 0));
    if (opts.beforeSeq !== undefined) query.andWhere('seq', '<', opts.beforeSeq);
    const ascending = opts.afterSeq !== undefined && opts.beforeSeq === undefined;
    const rows: MessageRow[] = await query.orderBy('seq', ascending ? 'asc' : 'desc').limit(opts.limit + 1);
    const hasMore = rows.length > opts.limit;
    const page = rows.slice(0, opts.limit);
    if (!ascending) page.reverse();
    return { items: await Promise.all(page.map((row) => this.toDto(row))), hasMore };
  }

  async send(
    userId: string,
    input: { clientMessageId: string; conversationId: string; kind: 'text' | 'image' | 'video' | 'audio'; body?: string | undefined; media?: any; replyToId?: string | undefined },
  ): Promise<{ message: MessageDto; duplicate: boolean }> {
    const existing: MessageRow | undefined = await this.db('messages').where({ sender_id: userId, client_message_id: input.clientMessageId }).first();
    if (existing) {
      if (existing.conversation_id !== input.conversationId) throw new AppError('CONFLICT', 'clientMessageId was already used.');
      this.metrics.messagesSent.inc({ kind: existing.kind, duplicate: 'true' });
      return { message: await this.toDto(existing), duplicate: true };
    }
    const members = await this.assertMember(input.conversationId, userId);
    const peer = this.peerOf(members, userId);
    if (peer && (await this.users.isBlockedEitherWay(userId, peer))) throw new AppError('BLOCKED', 'You can’t message this account.');
    if (input.replyToId) {
      const parent = await this.db('messages').where({ id: input.replyToId, conversation_id: input.conversationId }).first('id');
      if (!parent) throw new AppError('VALIDATION', 'The message you replied to is not in this conversation.');
    }
    if (input.media && Media.conversationOf(input.media.key) !== input.conversationId) {
      throw new AppError('VALIDATION', 'The attachment belongs to another conversation.');
    }
    const media = input.media ? await this.media.confirm(input.media, input.kind as MediaKind) : null;
    const body = input.body?.trim() ? input.body.trim() : null;

    try {
      const row = await this.insertMessage(input.conversationId, userId, input.clientMessageId, input.kind, body, media, input.replyToId ?? null);
      const message = await this.toDto(row);
      this.metrics.messagesSent.inc({ kind: message.kind, duplicate: 'false' });
      this.publish(message, members);
      return { message, duplicate: false };
    } catch (error: any) {
      if (error?.code === '23505') {
        const raced: MessageRow | undefined = await this.db('messages').where({ sender_id: userId, client_message_id: input.clientMessageId }).first();
        if (raced) return { message: await this.toDto(raced), duplicate: true };
      }
      throw error;
    }
  }

  /** Allocates the next per-conversation sequence and inserts the message atomically. */
  async insertMessage(
    conversationId: string,
    senderId: string,
    clientMessageId: string,
    kind: MessageKind,
    body: string | null,
    media: unknown,
    replyToId: string | null,
  ): Promise<MessageRow> {
    return this.db.transaction(async (trx) => {
      const [conv] = await trx('conversations')
        .where({ id: conversationId })
        .update({ last_seq: trx.raw('last_seq + 1'), last_message_at: trx.fn.now() })
        .returning(['last_seq']);
      const seq = Number(conv.last_seq);
      const [row] = await trx('messages')
        .insert({
          conversation_id: conversationId,
          seq,
          sender_id: senderId,
          client_message_id: clientMessageId,
          kind,
          body,
          media: media ? JSON.stringify(media) : null,
          reply_to_id: replyToId,
        })
        .returning('*');
      await trx('conversation_members').where({ conversation_id: conversationId }).update({ hidden_at: null });
      await trx('conversation_members')
        .where({ conversation_id: conversationId, user_id: senderId })
        .update({ last_read_seq: seq, last_delivered_seq: seq });
      return row as MessageRow;
    });
  }

  /** System-generated messages (call records) with an idempotent client id. */
  async insertSystem(conversationId: string, senderId: string, clientMessageId: string, kind: 'call' | 'system', payload: unknown) {
    const existing = await this.db('messages').where({ sender_id: senderId, client_message_id: clientMessageId }).first();
    if (existing) return this.toDto(existing);
    try {
      const row = await this.insertMessage(conversationId, senderId, clientMessageId, kind, null, payload, null);
      const message = await this.toDto(row);
      this.publish(message, await this.members(conversationId));
      return message;
    } catch (error: any) {
      if (error?.code === '23505') return this.toDto(await this.db('messages').where({ sender_id: senderId, client_message_id: clientMessageId }).first());
      throw error;
    }
  }

  private publish(message: MessageDto, members: string[]) {
    this.bus.toUsers(members, 'msg:new', message);
    this.onMessage(message, members.filter((id) => id !== message.senderId));
  }

  async receipt(userId: string, conversationId: string, upToSeq: number, kind: 'delivered' | 'read') {
    const members = await this.assertMember(conversationId, userId);
    const conv = await this.db('conversations').where({ id: conversationId }).first('last_seq');
    const target = Math.min(upToSeq, Number(conv?.last_seq ?? 0));
    const update: Record<string, unknown> = { last_delivered_seq: this.db.raw('GREATEST(last_delivered_seq, ?)', [target]) };
    if (kind === 'read') update.last_read_seq = this.db.raw('GREATEST(last_read_seq, ?)', [target]);
    const [row] = await this.db('conversation_members')
      .where({ conversation_id: conversationId, user_id: userId })
      .update(update)
      .returning(['last_delivered_seq', 'last_read_seq']);
    const payload = {
      conversationId,
      userId,
      deliveredSeq: Number(row.last_delivered_seq),
      readSeq: Number(row.last_read_seq),
    };
    this.bus.toUsers(members, 'msg:receipt', payload);
    return payload;
  }

  /** Messages after each cursor, plus summaries of conversations the device has not seen. */
  async sync(userId: string, cursors: Record<string, number>, limit: number) {
    const rows = await this.db('conversation_members as me')
      .join('conversations as c', 'c.id', 'me.conversation_id')
      .where('me.user_id', userId)
      .whereNotNull('c.last_message_at')
      .select('c.id', 'c.last_seq', 'me.cleared_before_seq');
    const changes: Array<{ conversationId: string; messages: MessageDto[]; hasMore: boolean }> = [];
    const unknown: string[] = [];
    for (const row of rows) {
      const cursor = cursors[row.id];
      if (cursor === undefined) {
        unknown.push(row.id);
        continue;
      }
      if (Number(row.last_seq) <= cursor) continue;
      const page = await this.listMessages(userId, row.id, { afterSeq: cursor, limit });
      changes.push({ conversationId: row.id, messages: page.items, hasMore: page.hasMore });
    }
    const conversations = await Promise.all(unknown.slice(0, 50).map((id) => this.getConversation(userId, id)));
    return { changes, conversations };
  }

  async hide(userId: string, conversationId: string) {
    await this.assertMember(conversationId, userId);
    const conv = await this.db('conversations').where({ id: conversationId }).first('last_seq');
    await this.db('conversation_members')
      .where({ conversation_id: conversationId, user_id: userId })
      .update({ hidden_at: this.db.fn.now(), cleared_before_seq: conv.last_seq, last_read_seq: conv.last_seq });
    this.bus.toUser(userId, 'conversation:hidden', { conversationId });
  }

  /** Sender can unsend; the row stays as a tombstone so sequence numbers remain contiguous. */
  async unsend(userId: string, messageId: string) {
    const row: MessageRow | undefined = await this.db('messages').where({ id: messageId }).first();
    if (!row) throw new AppError('NOT_FOUND', 'Message not found.');
    const members = await this.assertMember(row.conversation_id, userId);
    if (row.sender_id !== userId) throw new AppError('FORBIDDEN', 'You can only unsend your own messages.');
    if (row.kind === 'call' || row.kind === 'system') throw new AppError('VALIDATION', 'This message cannot be unsent.');
    if (row.deleted_at) return;
    const media = row.media as StoredMedia | null;
    await this.db('messages').where({ id: messageId }).update({ deleted_at: this.db.fn.now(), body: null, media: null });
    if (media?.key) await this.media.store.remove(media.key).catch(() => {});
    this.bus.toUsers(members, 'msg:deleted', { conversationId: row.conversation_id, messageId, seq: Number(row.seq) });
  }

  async unreadTotal(userId: string): Promise<number> {
    const row = await this.db('conversation_members as me')
      .join('messages as m', 'm.conversation_id', 'me.conversation_id')
      .where('me.user_id', userId)
      .whereNull('me.hidden_at')
      .whereRaw('m.seq > GREATEST(me.last_read_seq, me.cleared_before_seq)')
      .whereNot('m.sender_id', userId)
      .whereNull('m.deleted_at')
      .count<{ count: string }[]>('m.id as count');
    return Number(row[0]?.count ?? 0);
  }

  async mute(userId: string, conversationId: string, mutedUntil: Date | null) {
    await this.assertMember(conversationId, userId);
    await this.db('conversation_members').where({ conversation_id: conversationId, user_id: userId }).update({ muted_until: mutedUntil });
    this.bus.toUser(userId, 'conversation:muted', { conversationId, mutedUntil: iso(mutedUntil) });
    return { conversationId, mutedUntil: iso(mutedUntil) };
  }

  /** Conversation partners for presence authorization, excluding blocks in either direction. */
  async sharesConversation(userId: string, otherIds: string[]): Promise<string[]> {
    if (!otherIds.length) return [];
    const rows = await this.db('conversation_members as me')
      .join('conversation_members as other', 'other.conversation_id', 'me.conversation_id')
      .where('me.user_id', userId)
      .whereIn('other.user_id', otherIds)
      .whereNot('other.user_id', userId)
      .whereNotExists(function blocked() {
        this.select(1).from('user_blocks as b')
          .where((w) => w.where('b.blocker_id', userId).andWhereRaw('b.blocked_id = other.user_id'))
          .orWhere((w) => w.whereRaw('b.blocker_id = other.user_id').andWhere('b.blocked_id', userId));
      })
      .distinct('other.user_id');
    return rows.map((row: { user_id: string }) => row.user_id);
  }
}
