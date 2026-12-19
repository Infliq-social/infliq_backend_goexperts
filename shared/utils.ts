import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { CustomError, AuthToken, ServiceConfig } from './types';

export { CustomError };
import Redis from 'ioredis';

// Logger utility
export class Logger {
  private static instance: Logger;
  private serviceName: string;

  private constructor(serviceName: string) {
    this.serviceName = serviceName;
  }

  public static getInstance(serviceName: string): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger(serviceName);
    }
    return Logger.instance;
  }

  private formatMessage(level: string, message: string, meta?: any): string {
    const timestamp = new Date().toISOString();
    const logEntry = {
      timestamp,
      service: this.serviceName,
      level,
      message,
      ...meta
    };
    return JSON.stringify(logEntry);
  }

  public info(message: string, meta?: any): void {
    console.log(this.formatMessage('INFO', message, meta));
  }

  public error(message: string, meta?: any): void {
    console.error(this.formatMessage('ERROR', message, meta));
  }

  public warn(message: string, meta?: any): void {
    console.warn(this.formatMessage('WARN', message, meta));
  }

  public debug(message: string, meta?: any): void {
    if (process.env.NODE_ENV === 'development') {
      console.debug(this.formatMessage('DEBUG', message, meta));
    }
  }
}

// Redis client utility
export class RedisClient {
  private static instance: RedisClient;
  private client: Redis;

  private constructor(config: any) {
    this.client = new Redis(config);
    this.client.on('error', (err) => {
      Logger.getInstance('Redis').error('Redis connection error', { error: err.message });
    });
  }

  public static getInstance(config: any): RedisClient {
    if (!RedisClient.instance) {
      RedisClient.instance = new RedisClient(config);
    }
    return RedisClient.instance;
  }

  public getClient(): Redis {
    return this.client;
  }

  public async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch (error) {
      Logger.getInstance('Redis').error('Redis GET error', { key, error });
      return null;
    }
  }

  public async setex(key: string, ttl: number, value: string): Promise<boolean> {
    return this.set(key, value, ttl);
  }

  public async set(key: string, value: string, ttl?: number): Promise<boolean> {
    try {
      if (ttl) {
        await this.client.setex(key, ttl, value);
      } else {
        await this.client.set(key, value);
      }
      return true;
    } catch (error) {
      Logger.getInstance('Redis').error('Redis SET error', { key, error });
      return false;
    }
  }

  public async del(key: string): Promise<boolean> {
    try {
      await this.client.del(key);
      return true;
    } catch (error) {
      Logger.getInstance('Redis').error('Redis DEL error', { key, error });
      return false;
    }
  }

  public async exists(key: string): Promise<boolean> {
    try {
      const result = await this.client.exists(key);
      return result === 1;
    } catch (error) {
      Logger.getInstance('Redis').error('Redis EXISTS error', { key, error });
      return false;
    }
  }
}

// JWT utility
export class JWTUtil {
  private static secret: string;
  private static refreshSecret: string;

  public static initialize(secret: string, refreshSecret: string): void {
    JWTUtil.secret = secret;
    JWTUtil.refreshSecret = refreshSecret;
  }

  // Services other than auth never call initialize(); they verify with the shared JWT_SECRET.
  private static keys(): { secret: string; refreshSecret: string } {
    const secret = JWTUtil.secret || process.env['JWT_SECRET'];
    if (!secret) throw new CustomError('JWT_SECRET is not configured', 500, 'AUTH_NOT_CONFIGURED');
    const refreshSecret = JWTUtil.refreshSecret || process.env['JWT_REFRESH_SECRET'];
    if (process.env['NODE_ENV'] === 'production' && (!refreshSecret || refreshSecret === secret)) {
      throw new CustomError('JWT_REFRESH_SECRET must be set and must differ from JWT_SECRET', 500, 'AUTH_NOT_CONFIGURED');
    }
    return { secret, refreshSecret: refreshSecret || `${secret}_refresh` };
  }

  // jsonwebtoken rejects a payload `exp` combined with the expiresIn option.
  private static claims(payload: any): object {
    const { iat: _iat, exp: _exp, ...claims } = payload || {};
    return claims;
  }

  public static generateToken(payload: any, expiresIn: string = '15m'): string {
    return jwt.sign(JWTUtil.claims(payload), JWTUtil.keys().secret, { expiresIn } as jwt.SignOptions);
  }

  public static generateRefreshToken(payload: any, expiresIn: string = '7d'): string {
    return jwt.sign(JWTUtil.claims(payload), JWTUtil.keys().refreshSecret, { expiresIn } as jwt.SignOptions);
  }

  public static verifyToken(token: string): AuthToken {
    const { secret } = JWTUtil.keys();
    try {
      return jwt.verify(token, secret, { algorithms: ['HS256'] }) as AuthToken;
    } catch (error) {
      throw new CustomError('Invalid token', 401, 'INVALID_TOKEN');
    }
  }

  public static verifyRefreshToken(token: string): AuthToken {
    const { refreshSecret } = JWTUtil.keys();
    try {
      return jwt.verify(token, refreshSecret, { algorithms: ['HS256'] }) as AuthToken;
    } catch (error) {
      throw new CustomError('Invalid refresh token', 401, 'INVALID_REFRESH_TOKEN');
    }
  }
}

// Authentication middleware
export const authenticateToken = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      throw new CustomError('Access token required', 401, 'TOKEN_REQUIRED');
    }

    const decoded = JWTUtil.verifyToken(token);
    if (decoded.type === 'refresh') {
      throw new CustomError('Refresh tokens cannot access this route', 401, 'INVALID_TOKEN');
    }
    req.user = decoded;
    next();
  } catch (error) {
    next(error);
  }
};

// Rate limiting middleware
export const createRateLimit = (windowMs: number, max: number, message: string) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const redis = RedisClient.getInstance({ host: process.env.REDIS_HOST || 'localhost', port: parseInt(process.env.REDIS_PORT || '6379') });
      const key = `rate_limit:${req.ip}:${req.path}`;
      
      const current = await redis.get(key);
      const count = current ? parseInt(current) : 0;

      if (count >= max) {
        throw new CustomError(message, 429, 'RATE_LIMIT_EXCEEDED');
      }

      await redis.set(key, (count + 1).toString(), Math.ceil(windowMs / 1000));
      next();
    } catch (error) {
      next(error);
    }
  };
};

// Error handling middleware
// Express 4 does not catch rejected promises from async handlers; this forwards them to errorHandler.
export const asyncHandler = (handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res, next).catch(next);
  };

export const errorHandler = (err: Error, req: Request, res: Response, next: NextFunction): void => {
  const logger = Logger.getInstance('ErrorHandler');
  
  if (err instanceof CustomError) {
    logger.warn('Custom error', { 
      message: err.message, 
      status: err.status, 
      code: err.code,
      path: req.path,
      method: req.method 
    });
    
    res.status(err.status).json({
      success: false,
      error: err.message,
      code: err.code,
      details: err.details
    });
  } else {
    logger.error('Unhandled error', { 
      message: err.message, 
      stack: err.stack,
      path: req.path,
      method: req.method 
    });
    
    res.status(500).json({
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_ERROR'
    });
  }
};

// Request logging middleware
export const requestLogger = (serviceName: string) => {
  const logger = Logger.getInstance(serviceName);
  
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = Date.now();
    
    res.on('finish', () => {
      const duration = Date.now() - start;
      logger.info('Request completed', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration: `${duration}ms`,
        userAgent: req.get('User-Agent'),
        ip: req.ip
      });
    });
    
    next();
  };
};

// Validation middleware
export const validateRequest = (schema: any) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const { error } = schema.validate(req.body);
      if (error) {
        throw new CustomError(error.details[0].message, 400, 'VALIDATION_ERROR');
      }
      next();
    } catch (error) {
      next(error);
    }
  };
};

// CORS configuration
export const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'];
    
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  optionsSuccessStatus: 200
};

// Security headers middleware
export const securityHeaders = (req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
};

// Health check utility
export const createHealthCheck = (serviceName: string, dependencies: any) => {
  return async (req: Request, res: Response): Promise<void> => {
    const health = {
      service: serviceName,
      status: 'healthy' as const,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: process.env.npm_package_version || '1.0.0',
      dependencies: {}
    };

    // Check database connection
    try {
      await dependencies.database.raw('SELECT 1');
      health.dependencies.database = 'connected';
    } catch (error) {
      health.dependencies.database = 'disconnected';
      health.status = 'unhealthy';
    }

    // Check Redis connection
    try {
      const redis = RedisClient.getInstance(dependencies.redis);
      await redis.getClient().ping();
      health.dependencies.redis = 'connected';
    } catch (error) {
      health.dependencies.redis = 'disconnected';
      health.status = 'unhealthy';
    }

    res.status(health.status === 'healthy' ? 200 : 503).json(health);
  };
};

// Pagination utility
export const paginate = (page: number, limit: number, total: number) => {
  const totalPages = Math.ceil(total / limit);
  const hasNext = page < totalPages;
  const hasPrev = page > 1;

  return {
    page,
    limit,
    total,
    totalPages,
    hasNext,
    hasPrev
  };
};

// Password utility
export const hashPassword = async (password: string): Promise<string> => {
  const bcrypt = require('bcryptjs');
  return await bcrypt.hash(password, 12);
};

export const comparePassword = async (password: string, hash: string): Promise<boolean> => {
  const bcrypt = require('bcryptjs');
  return await bcrypt.compare(password, hash);
};

// File upload utility
export const generateFileName = (originalName: string): string => {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2);
  const extension = originalName.split('.').pop();
  return `${timestamp}_${random}.${extension}`;
};

// Email validation
export const isValidEmail = (email: string): boolean => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
};

// Phone validation
export const isValidPhone = (phone: string): boolean => {
  const phoneRegex = /^\+?[1-9]\d{1,14}$/;
  return phoneRegex.test(phone.replace(/\s/g, ''));
};

// Generate OTP
export const generateOTP = (length: number = 6): string => {
  let otp = '';
  for (let i = 0; i < length; i++) {
    otp += crypto.randomInt(0, 10).toString();
  }
  return otp;
};

// Sanitize input
export const sanitizeInput = (input: string): string => {
  return input.trim().replace(/[<>]/g, '');
};

// Generate UUID
export const generateUUID = (): string => {
  const { v4: uuidv4 } = require('uuid');
  return uuidv4();
};

// Retry utility
export const retry = async <T>(
  fn: () => Promise<T>,
  maxAttempts: number = 3,
  delay: number = 1000
): Promise<T> => {
  let lastError: Error;
  
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error as Error;
      if (attempt === maxAttempts) {
        throw lastError;
      }
      await new Promise(resolve => setTimeout(resolve, delay * attempt));
    }
  }
  
  throw lastError!;
};

// Circuit breaker
export class CircuitBreaker {
  private failures: number = 0;
  private lastFailureTime: number = 0;
  private state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';

  constructor(
    private threshold: number = 5,
    private timeout: number = 60000,
    private resetTimeout: number = 30000
  ) {}

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureTime > this.resetTimeout) {
        this.state = 'HALF_OPEN';
      } else {
        throw new Error('Circuit breaker is OPEN');
      }
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  private onSuccess(): void {
    this.failures = 0;
    this.state = 'CLOSED';
  }

  private onFailure(): void {
    this.failures++;
    this.lastFailureTime = Date.now();
    
    if (this.failures >= this.threshold) {
      this.state = 'OPEN';
    }
  }
}

// Extend Express Request interface
declare global {
  namespace Express {
    interface Request {
      user?: AuthToken;
    }
  }
}
