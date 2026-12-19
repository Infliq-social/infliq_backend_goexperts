import type Redis from 'ioredis';
import { AppError } from './errors';
import type { Metrics } from './metrics';
import type { Logger } from './logger';

export type Rule = { limit: number; windowMs: number };

export const RULES = {
  msgSend: { limit: 20, windowMs: 10_000 },
  receipt: { limit: 60, windowMs: 10_000 },
  typing: { limit: 5, windowMs: 1_000 },
  sync: { limit: 30, windowMs: 60_000 },
  presenceWatch: { limit: 30, windowMs: 60_000 },
  conversationCreate: { limit: 30, windowMs: 60 * 60_000 },
  mediaUpload: { limit: 30, windowMs: 10 * 60_000 },
  callInvite: { limit: 5, windowMs: 60_000 },
  callSignal: { limit: 300, windowMs: 10_000 },
  callControl: { limit: 30, windowMs: 10_000 },
  turnCredentials: { limit: 10, windowMs: 60_000 },
  report: { limit: 20, windowMs: 24 * 60 * 60_000 },
  block: { limit: 60, windowMs: 60 * 60_000 },
  http: { limit: 300, windowMs: 60_000 },
  devLogin: { limit: 30, windowMs: 60_000 },
} satisfies Record<string, Rule>;

export type RuleName = keyof typeof RULES;

const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('PTTL', KEYS[1]) }`;

export class RateLimiter {
  constructor(private redis: Redis, private metrics: Metrics, private log: Logger) {}

  /** Fixed-window counter. Fails open when Redis is unreachable so messaging keeps working. */
  async consume(rule: RuleName, subject: string): Promise<void> {
    const { limit, windowMs } = RULES[rule];
    let result: [number, number];
    try {
      result = (await this.redis.eval(SCRIPT, 1, `rl:${rule}:${subject}`, windowMs)) as [number, number];
    } catch (error) {
      this.log.warn('rate limiter unavailable', { rule, error: (error as Error).message });
      return;
    }
    const [count, ttl] = result;
    if (count > limit) {
      this.metrics.rateLimited.inc({ rule });
      throw new AppError('RATE_LIMITED', 'Too many requests. Slow down and try again shortly.', {
        retryAfterMs: Math.max(ttl, 0),
      });
    }
  }
}
