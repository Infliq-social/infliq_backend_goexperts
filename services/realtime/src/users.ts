import type { Knex } from 'knex';
import { AppError } from './errors';

export type Profile = { id: string; username: string; name: string; avatar: string | null; isVerified: boolean };

type UserRow = {
  id: string;
  username: string;
  name: string;
  avatar: string | null;
  is_verified: boolean | null;
  account_status: string;
  message_privacy: string;
};

export function toProfile(row: Pick<UserRow, 'id' | 'username' | 'name' | 'avatar' | 'is_verified'>): Profile {
  return { id: row.id, username: row.username, name: row.name, avatar: row.avatar ?? null, isVerified: !!row.is_verified };
}

export class Users {
  constructor(private db: Knex) {}

  async profiles(ids: string[]): Promise<Map<string, Profile>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows: UserRow[] = await this.db('users').whereIn('id', unique).select('id', 'username', 'name', 'avatar', 'is_verified');
    return new Map(rows.map((row) => [row.id, toProfile(row)]));
  }

  async requireActive(id: string): Promise<UserRow> {
    const row: UserRow | undefined = await this.db('users')
      .where({ id })
      .first('id', 'username', 'name', 'avatar', 'is_verified', 'account_status', 'message_privacy');
    if (!row || row.account_status !== 'active') throw new AppError('NOT_FOUND', 'This account is not available.');
    return row;
  }

  async isBlockedEitherWay(a: string, b: string): Promise<boolean> {
    const row = await this.db('user_blocks')
      .where({ blocker_id: a, blocked_id: b })
      .orWhere({ blocker_id: b, blocked_id: a })
      .first('blocker_id');
    return !!row;
  }

  /**
   * Whether `senderId` may start a new conversation or call with `recipientId`.
   * Existing conversations are not re-checked against privacy, only against blocks.
   */
  async assertCanReach(senderId: string, recipientId: string, existingConversation: boolean): Promise<UserRow> {
    if (senderId === recipientId) throw new AppError('VALIDATION', 'You cannot message or call yourself.');
    const recipient = await this.requireActive(recipientId);
    if (await this.isBlockedEitherWay(senderId, recipientId)) {
      throw new AppError('BLOCKED', 'You can’t contact this account.');
    }
    if (existingConversation) return recipient;
    if (recipient.message_privacy === 'nobody') {
      throw new AppError('PRIVACY', 'This account isn’t accepting new messages.');
    }
    if (recipient.message_privacy === 'following') {
      const follows = await this.db('follows').where({ follower_id: recipientId, following_id: senderId }).first('id');
      if (!follows) throw new AppError('PRIVACY', 'Only people this account follows can message them.');
    }
    return recipient;
  }

  async search(viewerId: string, query: string, limit: number): Promise<Profile[]> {
    const q = query.replace(/[%_\\]/g, (c) => `\\${c}`).toLowerCase();
    const rows: UserRow[] = await this.db('users')
      .where('account_status', 'active')
      .whereNot('id', viewerId)
      .modify((builder) => {
        if (q) builder.where((inner) => inner.whereRaw('lower(username) LIKE ?', [`${q}%`]).orWhereRaw('lower(name) LIKE ?', [`%${q}%`]));
      })
      .whereNotExists(function blocked() {
        this.select(1).from('user_blocks')
          .where((w) => w.whereRaw('user_blocks.blocker_id = users.id').andWhere('user_blocks.blocked_id', viewerId))
          .orWhere((w) => w.where('user_blocks.blocker_id', viewerId).andWhereRaw('user_blocks.blocked_id = users.id'));
      })
      .orderBy('username')
      .limit(limit)
      .select('id', 'username', 'name', 'avatar', 'is_verified');
    return rows.map(toProfile);
  }
}
