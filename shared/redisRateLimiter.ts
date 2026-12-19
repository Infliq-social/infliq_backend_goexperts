/**
 * Redis-based Distributed Rate Limiting
 * Works across multiple server instances
 */

import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';

interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  blockDuration?: number;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
  handler?: (req: Request, res: Response) => void;
}

class RedisRateLimiter {
  private redis: Redis;
  private connected: boolean = false;

  constructor(redisUrl?: string) {
    this.redis = new Redis(redisUrl || process.env.REDIS_URL || 'redis://localhost:6379', {
      retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
      maxRetriesPerRequest: 3,
    });

    this.redis.on('connect', () => {
      this.connected = true;
      console.log('[RedisRateLimiter] Connected to Redis');
    });

    this.redis.on('error', (err) => {
      console.error('[RedisRateLimiter] Redis error:', err);
      this.connected = false;
    });
  }

  /**
   * Create rate limiter middleware
   */
  middleware(config: RateLimitConfig) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        // Skip if skip function returns true
        if (config.skip && config.skip(req)) {
          return next();
        }

        // Generate key for this request
        const key = config.keyGenerator 
          ? config.keyGenerator(req)
          : this.defaultKeyGenerator(req);

        // Check if IP is blocked
        const blockKey = `blocked:${key}`;
        const isBlocked = await this.redis.get(blockKey);

        if (isBlocked) {
          const ttl = await this.redis.ttl(blockKey);
          return this.handleRateLimit(req, res, config, ttl * 1000);
        }

        // Increment counter
        const rateLimitKey = `ratelimit:${key}`;
        const requests = await this.redis.incr(rateLimitKey);

        // Set expiry on first request
        if (requests === 1) {
          await this.redis.pexpire(rateLimitKey, config.windowMs);
        }

        // Get TTL
        const ttl = await this.redis.pttl(rateLimitKey);

        // Set rate limit headers
        res.setHeader('X-RateLimit-Limit', config.maxRequests);
        res.setHeader('X-RateLimit-Remaining', Math.max(0, config.maxRequests - requests));
        res.setHeader('X-RateLimit-Reset', Date.now() + ttl);

        // Check if limit exceeded
        if (requests > config.maxRequests) {
          // Block IP if blockDuration is set
          if (config.blockDuration) {
            await this.redis.setex(blockKey, Math.floor(config.blockDuration / 1000), '1');
          }

          return this.handleRateLimit(req, res, config, config.blockDuration || ttl);
        }

        next();
      } catch (error) {
        console.error('[RedisRateLimiter] Error:', error);
        // Fail open - allow request if Redis is down
        next();
      }
    };
  }

  /**
   * Default key generator (IP + User ID)
   */
  private defaultKeyGenerator(req: Request): string {
    const userId = (req as any).user?.id || 'anonymous';
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    return `${ip}:${userId}`;
  }

  /**
   * Handle rate limit exceeded
   */
  private handleRateLimit(
    req: Request,
    res: Response,
    config: RateLimitConfig,
    retryAfter?: number
  ): void {
    if (config.handler) {
      config.handler(req, res);
    } else {
      res.status(429).json({
        error: 'Too many requests',
        message: 'You have exceeded the rate limit. Please try again later.',
        retryAfter: retryAfter ? Math.ceil(retryAfter / 1000) : 60,
        code: 'RATE_LIMIT_EXCEEDED',
      });
    }
  }

  /**
   * Sliding window rate limiter (more accurate)
   */
  slidingWindowMiddleware(config: RateLimitConfig) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (config.skip && config.skip(req)) {
          return next();
        }

        const key = config.keyGenerator 
          ? config.keyGenerator(req)
          : this.defaultKeyGenerator(req);

        const now = Date.now();
        const windowStart = now - config.windowMs;
        const slidingKey = `sliding:${key}`;

        // Use Redis sorted set for sliding window
        // Remove old entries
        await this.redis.zremrangebyscore(slidingKey, 0, windowStart);

        // Count current requests in window
        const requestCount = await this.redis.zcard(slidingKey);

        if (requestCount >= config.maxRequests) {
          const oldestRequest = await this.redis.zrange(slidingKey, 0, 0, 'WITHSCORES');
          const retryAfter = oldestRequest.length > 0 
            ? parseInt(oldestRequest[1]) + config.windowMs - now
            : config.windowMs;

          return this.handleRateLimit(req, res, config, retryAfter);
        }

        // Add current request
        await this.redis.zadd(slidingKey, now, `${now}:${Math.random()}`);

        // Set expiry
        await this.redis.pexpire(slidingKey, config.windowMs);

        // Set headers
        res.setHeader('X-RateLimit-Limit', config.maxRequests);
        res.setHeader('X-RateLimit-Remaining', Math.max(0, config.maxRequests - requestCount - 1));
        res.setHeader('X-RateLimit-Reset', now + config.windowMs);

        next();
      } catch (error) {
        console.error('[RedisRateLimiter] Sliding window error:', error);
        next();
      }
    };
  }

  /**
   * Token bucket rate limiter (allows bursts)
   */
  tokenBucketMiddleware(config: RateLimitConfig & { refillRate: number }) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (config.skip && config.skip(req)) {
          return next();
        }

        const key = config.keyGenerator 
          ? config.keyGenerator(req)
          : this.defaultKeyGenerator(req);

        const bucketKey = `bucket:${key}`;
        const now = Date.now();

        // Get current bucket state
        const bucketData = await this.redis.hgetall(bucketKey);
        
        let tokens = config.maxRequests;
        let lastRefill = now;

        if (bucketData.tokens) {
          tokens = parseFloat(bucketData.tokens);
          lastRefill = parseInt(bucketData.lastRefill);

          // Refill tokens based on time passed
          const timePassed = now - lastRefill;
          const tokensToAdd = (timePassed / 1000) * config.refillRate;
          tokens = Math.min(config.maxRequests, tokens + tokensToAdd);
        }

        // Check if we have tokens
        if (tokens < 1) {
          const timeToRefill = (1 - tokens) / config.refillRate * 1000;
          return this.handleRateLimit(req, res, config, timeToRefill);
        }

        // Consume one token
        tokens -= 1;

        // Update bucket
        await this.redis.hset(bucketKey, {
          tokens: tokens.toString(),
          lastRefill: now.toString(),
        });
        await this.redis.pexpire(bucketKey, config.windowMs);

        // Set headers
        res.setHeader('X-RateLimit-Limit', config.maxRequests);
        res.setHeader('X-RateLimit-Remaining', Math.floor(tokens));

        next();
      } catch (error) {
        console.error('[RedisRateLimiter] Token bucket error:', error);
        next();
      }
    };
  }

  /**
   * Reset rate limit for a key
   */
  async reset(key: string): Promise<void> {
    await this.redis.del(`ratelimit:${key}`);
    await this.redis.del(`blocked:${key}`);
    await this.redis.del(`sliding:${key}`);
    await this.redis.del(`bucket:${key}`);
  }

  /**
   * Get remaining requests for a key
   */
  async getRemaining(key: string, maxRequests: number): Promise<number> {
    const rateLimitKey = `ratelimit:${key}`;
    const requests = await this.redis.get(rateLimitKey);
    return Math.max(0, maxRequests - parseInt(requests || '0'));
  }

  /**
   * Check if key is blocked
   */
  async isBlocked(key: string): Promise<boolean> {
    const blockKey = `blocked:${key}`;
    const isBlocked = await this.redis.get(blockKey);
    return !!isBlocked;
  }

  /**
   * Close Redis connection
   */
  async close(): Promise<void> {
    await this.redis.quit();
  }
}

// Create singleton instance
const redisRateLimiter = new RedisRateLimiter();

// Export middleware creators
export const createRateLimiter = (config: RateLimitConfig) => {
  return redisRateLimiter.middleware(config);
};

export const createSlidingWindowLimiter = (config: RateLimitConfig) => {
  return redisRateLimiter.slidingWindowMiddleware(config);
};

export const createTokenBucketLimiter = (config: RateLimitConfig & { refillRate: number }) => {
  return redisRateLimiter.tokenBucketMiddleware(config);
};

// Export pre-configured limiters
export const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxRequests: 5,
  blockDuration: 15 * 60 * 1000, // Block for 15 minutes
  keyGenerator: (req) => {
    const email = req.body?.email || 'unknown';
    const ip = req.ip || 'unknown';
    return `auth:${ip}:${email}`;
  },
});

export const apiRateLimiter = createSlidingWindowLimiter({
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 60,
  keyGenerator: (req) => {
    const userId = (req as any).user?.id || 'anonymous';
    const ip = req.ip || 'unknown';
    return `api:${ip}:${userId}`;
  },
});

export const uploadRateLimiter = createTokenBucketLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  maxRequests: 100, // 100 tokens
  refillRate: 1, // 1 token per second
  keyGenerator: (req) => {
    const userId = (req as any).user?.id || 'anonymous';
    return `upload:${userId}`;
  },
});

export default redisRateLimiter;

