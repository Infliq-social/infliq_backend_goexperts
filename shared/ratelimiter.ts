import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';
import crypto from 'crypto';
import { promisify } from 'util';

// Rate limiting strategies
export enum RateLimitStrategy {
  FIXED_WINDOW = 'fixed_window',
  SLIDING_WINDOW = 'sliding_window',
  TOKEN_BUCKET = 'token_bucket',
  LEAKY_BUCKET = 'leaky_bucket',
  ADAPTIVE = 'adaptive'
}

// Rate limit configuration
interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  strategy: RateLimitStrategy;
  keyGenerator?: (req: Request) => string;
  skipSuccessfulRequests?: boolean;
  skipFailedRequests?: boolean;
  onLimitReached?: (req: Request, res: Response) => void;
}

// Bot detection configuration
interface BotDetectionConfig {
  enabled: boolean;
  suspiciousPatterns: string[];
  userAgentBlacklist: string[];
  ipBlacklist: string[];
  behaviorAnalysis: {
    enabled: boolean;
    requestFrequencyThreshold: number;
    suspiciousPathPatterns: string[];
    timeWindowMs: number;
  };
  captchaThreshold: number;
  challengeResponse: {
    enabled: boolean;
    difficulty: 'easy' | 'medium' | 'hard';
  };
}

// Rate limit result
interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetTime: number;
  retryAfter?: number;
  reason?: string;
}

// Bot detection result
interface BotDetectionResult {
  isBot: boolean;
  confidence: number;
  reasons: string[];
  action: 'allow' | 'block' | 'challenge' | 'monitor';
}

class AdvancedRateLimiter {
  private redis: Redis;
  private config: RateLimitConfig;
  private botConfig: BotDetectionConfig;
  private requestCounts: Map<string, { count: number; resetTime: number }> = new Map();
  private botScores: Map<string, { score: number; lastSeen: Date }> = new Map();
  private suspiciousIPs: Set<string> = new Set();
  private whitelistedIPs: Set<string> = new Set();

  constructor(redis: Redis, config: RateLimitConfig, botConfig: BotDetectionConfig) {
    this.redis = redis;
    this.config = config;
    this.botConfig = botConfig;
    
    this.initializeBotDetection();
    this.startCleanupTasks();
  }

  private initializeBotDetection(): void {
    // Load known bot patterns
    this.botConfig.suspiciousPatterns = [
      'bot', 'crawler', 'spider', 'scraper', 'automated',
      'python', 'curl', 'wget', 'httpie', 'postman',
      'headless', 'phantom', 'selenium', 'puppeteer'
    ];

    // Load suspicious user agents
    this.botConfig.userAgentBlacklist = [
      'bot', 'crawler', 'spider', 'scraper',
      'python-requests', 'curl', 'wget', 'httpie'
    ];

    // Load suspicious path patterns
    this.botConfig.behaviorAnalysis.suspiciousPathPatterns = [
      '/admin', '/wp-admin', '/phpmyadmin', '/.env',
      '/api/v1/users', '/api/v1/posts', '/api/v1/search'
    ];
  }

  // Main rate limiting middleware
  rateLimitMiddleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        // Generate rate limit key
        const key = this.generateRateLimitKey(req);
        
        // Check if IP is whitelisted
        if (this.isWhitelisted(req.ip)) {
          return next();
        }

        // Bot detection
        const botResult = await this.detectBot(req);
        if (botResult.action === 'block') {
          return this.handleBotBlock(req, res, botResult);
        }

        // Apply rate limiting
        const rateLimitResult = await this.checkRateLimit(key, req);
        
        if (!rateLimitResult.allowed) {
          return this.handleRateLimitExceeded(req, res, rateLimitResult);
        }

        // Update bot score based on request
        await this.updateBotScore(req, botResult);

        // Add rate limit headers
        res.setHeader('X-RateLimit-Limit', this.config.maxRequests);
        res.setHeader('X-RateLimit-Remaining', rateLimitResult.remaining);
        res.setHeader('X-RateLimit-Reset', rateLimitResult.resetTime);

        next();
      } catch (error) {
        console.error('Rate limiting error:', error);
        next();
      }
    };
  }

  // Generate rate limit key
  private generateRateLimitKey(req: Request): string {
    if (this.config.keyGenerator) {
      return this.config.keyGenerator(req);
    }

    // Default key generation
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const userAgent = req.get('User-Agent') || 'unknown';
    
    // Use IP + User-Agent hash for more granular limiting
    const hash = crypto.createHash('sha256')
      .update(ip + userAgent)
      .digest('hex')
      .substring(0, 16);

    return `rate_limit:${hash}`;
  }

  // Check rate limit based on strategy
  private async checkRateLimit(key: string, req: Request): Promise<RateLimitResult> {
    switch (this.config.strategy) {
      case RateLimitStrategy.FIXED_WINDOW:
        return this.fixedWindowRateLimit(key);
      case RateLimitStrategy.SLIDING_WINDOW:
        return this.slidingWindowRateLimit(key);
      case RateLimitStrategy.TOKEN_BUCKET:
        return this.tokenBucketRateLimit(key);
      case RateLimitStrategy.LEAKY_BUCKET:
        return this.leakyBucketRateLimit(key);
      case RateLimitStrategy.ADAPTIVE:
        return this.adaptiveRateLimit(key, req);
      default:
        return this.fixedWindowRateLimit(key);
    }
  }

  // Fixed window rate limiting
  private async fixedWindowRateLimit(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = Math.floor(now / this.config.windowMs) * this.config.windowMs;
    const windowKey = `${key}:${windowStart}`;
    
    const current = await this.redis.incr(windowKey);
    
    if (current === 1) {
      await this.redis.expire(windowKey, Math.ceil(this.config.windowMs / 1000));
    }

    const remaining = Math.max(0, this.config.maxRequests - current);
    const resetTime = windowStart + this.config.windowMs;

    return {
      allowed: current <= this.config.maxRequests,
      remaining,
      resetTime
    };
  }

  // Sliding window rate limiting
  private async slidingWindowRateLimit(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - this.config.windowMs;
    
    // Remove old entries
    await this.redis.zremrangebyscore(key, 0, windowStart);
    
    // Add current request
    await this.redis.zadd(key, now, `${now}-${Math.random()}`);
    
    // Count requests in window
    const count = await this.redis.zcard(key);
    
    // Set expiration
    await this.redis.expire(key, Math.ceil(this.config.windowMs / 1000));

    const remaining = Math.max(0, this.config.maxRequests - count);
    const resetTime = now + this.config.windowMs;

    return {
      allowed: count <= this.config.maxRequests,
      remaining,
      resetTime
    };
  }

  // Token bucket rate limiting
  private async tokenBucketRateLimit(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const bucketKey = `${key}:bucket`;
    
    // Get current bucket state
    const bucketData = await this.redis.hmget(bucketKey, 'tokens', 'lastRefill');
    let tokens = parseInt(bucketData[0]) || this.config.maxRequests;
    let lastRefill = parseInt(bucketData[1]) || now;
    
    // Refill tokens based on time passed
    const timePassed = now - lastRefill;
    const tokensToAdd = Math.floor(timePassed / (this.config.windowMs / this.config.maxRequests));
    
    if (tokensToAdd > 0) {
      tokens = Math.min(this.config.maxRequests, tokens + tokensToAdd);
      lastRefill = now;
    }
    
    // Check if request can be processed
    if (tokens > 0) {
      tokens--;
      
      // Update bucket state
      await this.redis.hmset(bucketKey, 'tokens', tokens, 'lastRefill', lastRefill);
      await this.redis.expire(bucketKey, Math.ceil(this.config.windowMs / 1000));
      
      return {
        allowed: true,
        remaining: tokens,
        resetTime: now + this.config.windowMs
      };
    } else {
      return {
        allowed: false,
        remaining: 0,
        resetTime: now + this.config.windowMs,
        retryAfter: Math.ceil((this.config.windowMs / this.config.maxRequests) / 1000)
      };
    }
  }

  // Leaky bucket rate limiting
  private async leakyBucketRateLimit(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const bucketKey = `${key}:leaky`;
    
    // Get bucket state
    const bucketData = await this.redis.hmget(bucketKey, 'level', 'lastLeak');
    let level = parseInt(bucketData[0]) || 0;
    let lastLeak = parseInt(bucketData[1]) || now;
    
    // Leak tokens based on time passed
    const timePassed = now - lastLeak;
    const leakRate = this.config.maxRequests / this.config.windowMs;
    const leakedTokens = timePassed * leakRate;
    
    level = Math.max(0, level - leakedTokens);
    lastLeak = now;
    
    // Check if request can be processed
    if (level < this.config.maxRequests) {
      level++;
      
      // Update bucket state
      await this.redis.hmset(bucketKey, 'level', level, 'lastLeak', lastLeak);
      await this.redis.expire(bucketKey, Math.ceil(this.config.windowMs / 1000));
      
      return {
        allowed: true,
        remaining: this.config.maxRequests - level,
        resetTime: now + this.config.windowMs
      };
    } else {
      return {
        allowed: false,
        remaining: 0,
        resetTime: now + this.config.windowMs,
        retryAfter: Math.ceil((this.config.maxRequests - level) / leakRate / 1000)
      };
    }
  }

  // Adaptive rate limiting
  private async adaptiveRateLimit(key: string, req: Request): Promise<RateLimitResult> {
    // Get user's bot score
    const botScore = await this.getBotScore(req.ip || 'unknown');
    
    // Adjust rate limit based on bot score
    let adjustedMaxRequests = this.config.maxRequests;
    if (botScore > 0.7) {
      adjustedMaxRequests = Math.floor(this.config.maxRequests * 0.1); // 10% of normal limit
    } else if (botScore > 0.4) {
      adjustedMaxRequests = Math.floor(this.config.maxRequests * 0.5); // 50% of normal limit
    }
    
    // Use sliding window with adjusted limit
    const now = Date.now();
    const windowStart = now - this.config.windowMs;
    
    await this.redis.zremrangebyscore(key, 0, windowStart);
    await this.redis.zadd(key, now, `${now}-${Math.random()}`);
    
    const count = await this.redis.zcard(key);
    await this.redis.expire(key, Math.ceil(this.config.windowMs / 1000));

    const remaining = Math.max(0, adjustedMaxRequests - count);
    const resetTime = now + this.config.windowMs;

    return {
      allowed: count <= adjustedMaxRequests,
      remaining,
      resetTime,
      reason: botScore > 0.4 ? 'bot_detected' : undefined
    };
  }

  // Bot detection
  private async detectBot(req: Request): Promise<BotDetectionResult> {
    if (!this.botConfig.enabled) {
      return { isBot: false, confidence: 0, reasons: [], action: 'allow' };
    }

    const reasons: string[] = [];
    let confidence = 0;

    // Check IP blacklist
    if (this.botConfig.ipBlacklist.includes(req.ip || '')) {
      reasons.push('blacklisted_ip');
      confidence += 0.9;
    }

    // Check user agent
    const userAgent = req.get('User-Agent') || '';
    const suspiciousUA = this.botConfig.userAgentBlacklist.some(pattern => 
      userAgent.toLowerCase().includes(pattern.toLowerCase())
    );
    
    if (suspiciousUA) {
      reasons.push('suspicious_user_agent');
      confidence += 0.6;
    }

    // Check for bot patterns in user agent
    const botPattern = this.botConfig.suspiciousPatterns.some(pattern => 
      userAgent.toLowerCase().includes(pattern.toLowerCase())
    );
    
    if (botPattern) {
      reasons.push('bot_pattern_detected');
      confidence += 0.7;
    }

    // Check request headers
    if (!req.get('Accept') || !req.get('Accept-Language')) {
      reasons.push('missing_headers');
      confidence += 0.3;
    }

    // Check for suspicious request patterns
    if (this.botConfig.behaviorAnalysis.enabled) {
      const behaviorScore = await this.analyzeBehavior(req);
      confidence += behaviorScore;
      if (behaviorScore > 0.5) {
        reasons.push('suspicious_behavior');
      }
    }

    // Check request frequency
    const frequencyScore = await this.checkRequestFrequency(req);
    confidence += frequencyScore;
    if (frequencyScore > 0.5) {
      reasons.push('high_frequency');
    }

    // Determine action based on confidence
    let action: 'allow' | 'block' | 'challenge' | 'monitor' = 'allow';
    
    if (confidence >= this.botConfig.captchaThreshold) {
      action = 'challenge';
    } else if (confidence >= 0.8) {
      action = 'block';
    } else if (confidence >= 0.5) {
      action = 'monitor';
    }

    return {
      isBot: confidence > 0.5,
      confidence,
      reasons,
      action
    };
  }

  // Analyze request behavior
  private async analyzeBehavior(req: Request): Promise<number> {
    const ip = req.ip || 'unknown';
    const path = req.path;
    let score = 0;

    // Check for suspicious path patterns
    const suspiciousPath = this.botConfig.behaviorAnalysis.suspiciousPathPatterns.some(pattern => 
      path.includes(pattern)
    );
    
    if (suspiciousPath) {
      score += 0.4;
    }

    // Check request method
    if (req.method === 'POST' && !req.get('Content-Type')) {
      score += 0.2;
    }

    // Check for missing referer on POST requests
    if (req.method === 'POST' && !req.get('Referer')) {
      score += 0.1;
    }

    // Check for rapid requests to different endpoints
    const behaviorKey = `behavior:${ip}`;
    const now = Date.now();
    const windowStart = now - this.botConfig.behaviorAnalysis.timeWindowMs;
    
    await this.redis.zremrangebyscore(behaviorKey, 0, windowStart);
    await this.redis.zadd(behaviorKey, now, `${now}:${path}`);
    
    const uniquePaths = await this.redis.zcard(behaviorKey);
    if (uniquePaths > 10) {
      score += 0.3;
    }

    await this.redis.expire(behaviorKey, Math.ceil(this.botConfig.behaviorAnalysis.timeWindowMs / 1000));

    return Math.min(score, 1.0);
  }

  // Check request frequency
  private async checkRequestFrequency(req: Request): Promise<number> {
    const ip = req.ip || 'unknown';
    const frequencyKey = `frequency:${ip}`;
    const now = Date.now();
    const windowStart = now - this.botConfig.behaviorAnalysis.timeWindowMs;
    
    await this.redis.zremrangebyscore(frequencyKey, 0, windowStart);
    await this.redis.zadd(frequencyKey, now, now);
    
    const requestCount = await this.redis.zcard(frequencyKey);
    await this.redis.expire(frequencyKey, Math.ceil(this.botConfig.behaviorAnalysis.timeWindowMs / 1000));

    const threshold = this.botConfig.behaviorAnalysis.requestFrequencyThreshold;
    
    if (requestCount > threshold) {
      return Math.min((requestCount - threshold) / threshold, 1.0);
    }

    return 0;
  }

  // Update bot score
  private async updateBotScore(req: Request, botResult: BotDetectionResult): Promise<void> {
    const ip = req.ip || 'unknown';
    const scoreKey = `bot_score:${ip}`;
    
    let currentScore = 0;
    const scoreData = await this.redis.get(scoreKey);
    if (scoreData) {
      currentScore = parseFloat(scoreData);
    }

    // Update score based on bot detection result
    if (botResult.isBot) {
      currentScore += 0.1;
    } else {
      currentScore = Math.max(0, currentScore - 0.05);
    }

    // Decay score over time
    currentScore *= 0.95;

    await this.redis.setex(scoreKey, 3600, currentScore.toString()); // 1 hour TTL
  }

  // Get bot score
  private async getBotScore(ip: string): Promise<number> {
    const scoreKey = `bot_score:${ip}`;
    const scoreData = await this.redis.get(scoreKey);
    return scoreData ? parseFloat(scoreData) : 0;
  }

  // Handle rate limit exceeded
  private handleRateLimitExceeded(req: Request, res: Response, result: RateLimitResult): void {
    res.status(429).json({
      error: 'Rate limit exceeded',
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfter: result.retryAfter,
      reason: result.reason
    });

    if (this.config.onLimitReached) {
      this.config.onLimitReached(req, res);
    }
  }

  // Handle bot block
  private handleBotBlock(req: Request, res: Response, botResult: BotDetectionResult): void {
    res.status(403).json({
      error: 'Access denied',
      code: 'BOT_DETECTED',
      reasons: botResult.reasons,
      confidence: botResult.confidence
    });
  }

  // Utility methods
  private isWhitelisted(ip: string): boolean {
    return this.whitelistedIPs.has(ip);
  }

  private async startCleanupTasks(): Promise<void> {
    // Clean up old data every hour
    setInterval(async () => {
      await this.cleanupOldData();
    }, 3600000);
  }

  private async cleanupOldData(): Promise<void> {
    const now = Date.now();
    const cutoff = now - (24 * 60 * 60 * 1000); // 24 hours ago

    // Clean up old bot scores
    const keys = await this.redis.keys('bot_score:*');
    for (const key of keys) {
      const scoreData = await this.redis.get(key);
      if (scoreData) {
        const score = parseFloat(scoreData);
        if (score < 0.1) {
          await this.redis.del(key);
        }
      }
    }

    // Clean up old behavior data
    const behaviorKeys = await this.redis.keys('behavior:*');
    for (const key of behaviorKeys) {
      await this.redis.zremrangebyscore(key, 0, cutoff);
    }
  }

  // Public methods
  async addToWhitelist(ip: string): Promise<void> {
    this.whitelistedIPs.add(ip);
  }

  async removeFromWhitelist(ip: string): Promise<void> {
    this.whitelistedIPs.delete(ip);
  }

  async addToBlacklist(ip: string): Promise<void> {
    this.suspiciousIPs.add(ip);
    this.botConfig.ipBlacklist.push(ip);
  }

  async removeFromBlacklist(ip: string): Promise<void> {
    this.suspiciousIPs.delete(ip);
    this.botConfig.ipBlacklist = this.botConfig.ipBlacklist.filter(ipAddr => ipAddr !== ip);
  }

  async getBotScore(ip: string): Promise<number> {
    return this.getBotScore(ip);
  }

  async getRateLimitStatus(key: string): Promise<any> {
    const data = await this.redis.hmget(key, 'count', 'resetTime');
    return {
      count: parseInt(data[0]) || 0,
      resetTime: parseInt(data[1]) || 0,
      remaining: Math.max(0, this.config.maxRequests - (parseInt(data[0]) || 0))
    };
  }
}

export default AdvancedRateLimiter;
