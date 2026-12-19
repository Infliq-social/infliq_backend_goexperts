import type Redis from 'ioredis';
import type { Knex } from 'knex';
import type { Config } from './config';
import type { Logger } from './logger';

const DAY_MS = 24 * 3600 * 1000;

/** Daily purge of data past its retention window. A Redis lock keeps it to one instance per run. */
export class Retention {
  private timer?: NodeJS.Timeout;

  constructor(private db: Knex, private redis: Redis, private config: Config['retention'], private log: Logger) {}

  async run(now = Date.now()) {
    const cutoff = (days: number) => new Date(now - days * DAY_MS);
    const calls = await this.db('calls').where('state', 'ended').andWhere('created_at', '<', cutoff(this.config.callHistoryDays)).delete();
    const reports = await this.db('reports')
      .whereIn('status', ['actioned', 'dismissed'])
      .andWhere('created_at', '<', cutoff(this.config.closedReportDays))
      .delete();
    const devices = await this.db('devices').whereNotNull('revoked_at').andWhere('revoked_at', '<', cutoff(this.config.revokedDeviceDays)).delete();
    const stale = await this.db('devices')
      .whereNull('revoked_at')
      .andWhere('last_seen_at', '<', cutoff(this.config.revokedDeviceDays * 3))
      .update({ revoked_at: new Date(now), expo_push_token: null, voip_token: null, fcm_token: null });
    const result = { calls, reports, devices, staleDevices: stale };
    this.log.info('retention run', result);
    return result;
  }

  private async tick() {
    const acquired = await this.redis.set('retention:lock', '1', 'EX', 23 * 3600, 'NX');
    if (!acquired) return;
    await this.run();
  }

  start() {
    const run = () => this.tick().catch((error) => this.log.error('retention failed', { error: (error as Error).message }));
    setTimeout(run, 60_000).unref();
    this.timer = setInterval(run, 3600_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
