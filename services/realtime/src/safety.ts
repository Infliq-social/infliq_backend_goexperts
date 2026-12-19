import type { Knex } from 'knex';
import { AppError } from './errors';
import type { Users, Profile } from './users';

export class Safety {
  constructor(private db: Knex, private users: Users, private onBlocked: (blockerId: string, blockedId: string) => Promise<void>) {}

  async block(blockerId: string, blockedId: string): Promise<void> {
    if (blockerId === blockedId) throw new AppError('VALIDATION', 'You cannot block yourself.');
    await this.users.requireActive(blockedId).catch(() => {
      throw new AppError('NOT_FOUND', 'This account is not available.');
    });
    await this.db('user_blocks').insert({ blocker_id: blockerId, blocked_id: blockedId }).onConflict(['blocker_id', 'blocked_id']).ignore();
    await this.onBlocked(blockerId, blockedId);
  }

  async unblock(blockerId: string, blockedId: string): Promise<void> {
    await this.db('user_blocks').where({ blocker_id: blockerId, blocked_id: blockedId }).delete();
  }

  async list(blockerId: string): Promise<Array<Profile & { blockedAt: string }>> {
    const rows = await this.db('user_blocks as b')
      .join('users as u', 'u.id', 'b.blocked_id')
      .where('b.blocker_id', blockerId)
      .orderBy('b.created_at', 'desc')
      .select('u.id', 'u.username', 'u.name', 'u.avatar', 'u.is_verified', 'b.created_at');
    return rows.map((row: any) => ({
      id: row.id,
      username: row.username,
      name: row.name,
      avatar: row.avatar ?? null,
      isVerified: !!row.is_verified,
      blockedAt: new Date(row.created_at).toISOString(),
    }));
  }

  /** Reporters may only report what they can see: a user, a message in their conversation, or their call. */
  async report(reporterId: string, input: { targetType: 'user' | 'message' | 'call'; targetId: string; reason: string; details?: string | undefined }) {
    let reportedUserId: string | null = null;
    if (input.targetType === 'user') {
      if (input.targetId === reporterId) throw new AppError('VALIDATION', 'You cannot report yourself.');
      const exists = await this.db('users').where({ id: input.targetId }).first('id');
      if (!exists) throw new AppError('NOT_FOUND', 'Account not found.');
      reportedUserId = input.targetId;
    } else if (input.targetType === 'message') {
      const row = await this.db('messages as m')
        .join('conversation_members as cm', 'cm.conversation_id', 'm.conversation_id')
        .where({ 'm.id': input.targetId, 'cm.user_id': reporterId })
        .first('m.sender_id');
      if (!row) throw new AppError('NOT_FOUND', 'Message not found.');
      if (row.sender_id === reporterId) throw new AppError('VALIDATION', 'You cannot report your own message.');
      reportedUserId = row.sender_id;
    } else {
      const row = await this.db('calls').where({ id: input.targetId })
        .andWhere((w) => w.where('caller_id', reporterId).orWhere('callee_id', reporterId))
        .first('caller_id', 'callee_id');
      if (!row) throw new AppError('NOT_FOUND', 'Call not found.');
      reportedUserId = row.caller_id === reporterId ? row.callee_id : row.caller_id;
    }
    const [created] = await this.db('reports')
      .insert({
        reporter_id: reporterId,
        target_type: input.targetType,
        target_id: input.targetId,
        reported_user_id: reportedUserId,
        reason: input.reason,
        details: input.details || null,
      })
      .returning(['id', 'status', 'created_at']);
    return { id: created.id as string, status: created.status as string };
  }
}
