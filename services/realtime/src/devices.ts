import type { Knex } from 'knex';

export type DeviceInput = {
  platform: 'ios' | 'android' | 'web';
  expoPushToken?: string | undefined;
  voipToken?: string | undefined;
  fcmToken?: string | undefined;
  appVersion?: string | undefined;
};

const TOKEN_COLUMNS = { expoPushToken: 'expo_push_token', voipToken: 'voip_token', fcmToken: 'fcm_token' } as const;

export class Devices {
  constructor(private db: Knex) {}

  async register(userId: string, deviceId: string, input: DeviceInput) {
    return this.db.transaction(async (trx) => {
      const row: Record<string, unknown> = {
        user_id: userId,
        device_id: deviceId,
        platform: input.platform,
        app_version: input.appVersion ?? null,
        last_seen_at: trx.fn.now(),
        revoked_at: null,
      };
      for (const [field, column] of Object.entries(TOKEN_COLUMNS)) {
        const token = input[field as keyof typeof TOKEN_COLUMNS];
        if (token === undefined) continue;
        row[column] = token;
        // A push token identifies a physical install; it must never deliver another account's notifications.
        await trx('devices')
          .where(column, token)
          .andWhere((w) => w.whereNot('user_id', userId).orWhereNot('device_id', deviceId))
          .update({ [column]: null });
      }
      const [saved] = await trx('devices')
        .insert(row)
        .onConflict(['user_id', 'device_id'])
        .merge()
        .returning(['id', 'device_id', 'platform', 'expo_push_token', 'voip_token', 'fcm_token', 'last_seen_at']);
      return {
        deviceId: saved.device_id as string,
        platform: saved.platform as string,
        push: { expo: !!saved.expo_push_token, voip: !!saved.voip_token, fcm: !!saved.fcm_token },
      };
    });
  }

  async revoke(userId: string, deviceId: string) {
    await this.db('devices')
      .where({ user_id: userId, device_id: deviceId })
      .update({ revoked_at: this.db.fn.now(), expo_push_token: null, voip_token: null, fcm_token: null });
  }
}
