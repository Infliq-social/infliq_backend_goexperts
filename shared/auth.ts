import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { promisify } from 'util';
import { Request, Response, NextFunction } from 'express';

// Types
interface JWTPayload {
  userId: string;
  email: string;
  role: string;
  permissions: string[];
  iat?: number;
  exp?: number;
}

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface SecurityConfig {
  jwtSecret: string;
  jwtRefreshSecret: string;
  jwtExpiresIn: string;
  jwtRefreshExpiresIn: string;
  bcryptRounds: number;
  maxLoginAttempts: number;
  lockoutDuration: number;
}

class JWTAuthService {
  private config: SecurityConfig;
  private blacklistedTokens: Set<string> = new Set();
  private loginAttempts: Map<string, { count: number; lastAttempt: Date }> = new Map();

  constructor() {
    this.config = {
      jwtSecret: process.env.JWT_SECRET || this.generateSecureSecret(),
      jwtRefreshSecret: process.env.JWT_REFRESH_SECRET || this.generateSecureSecret(),
      jwtExpiresIn: process.env.JWT_EXPIRES_IN || '15m',
      jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
      bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || '12'),
      maxLoginAttempts: parseInt(process.env.MAX_LOGIN_ATTEMPTS || '5'),
      lockoutDuration: parseInt(process.env.LOCKOUT_DURATION || '900000') // 15 minutes
    };
  }

  private generateSecureSecret(): string {
    return crypto.randomBytes(64).toString('hex');
  }

  // Generate secure token pair
  async generateTokenPair(payload: Omit<JWTPayload, 'iat' | 'exp'>): Promise<TokenPair> {
    const accessTokenPayload: JWTPayload = {
      ...payload,
      iat: Math.floor(Date.now() / 1000)
    };

    const refreshTokenPayload = {
      userId: payload.userId,
      type: 'refresh',
      iat: Math.floor(Date.now() / 1000)
    };

    const accessToken = jwt.sign(accessTokenPayload, this.config.jwtSecret, {
      expiresIn: this.config.jwtExpiresIn,
      algorithm: 'HS256'
    });

    const refreshToken = jwt.sign(refreshTokenPayload, this.config.jwtRefreshSecret, {
      expiresIn: this.config.jwtRefreshExpiresIn,
      algorithm: 'HS256'
    });

    const decoded = jwt.decode(accessToken) as JWTPayload;
    const expiresIn = decoded.exp! - decoded.iat!;

    return {
      accessToken,
      refreshToken,
      expiresIn
    };
  }

  // Verify access token
  async verifyAccessToken(token: string): Promise<JWTPayload | null> {
    try {
      if (this.blacklistedTokens.has(token)) {
        return null;
      }

      const decoded = jwt.verify(token, this.config.jwtSecret, {
        algorithms: ['HS256']
      }) as JWTPayload;

      return decoded;
    } catch (error) {
      return null;
    }
  }

  // Verify refresh token
  async verifyRefreshToken(token: string): Promise<{ userId: string } | null> {
    try {
      const decoded = jwt.verify(token, this.config.jwtRefreshSecret, {
        algorithms: ['HS256']
      }) as any;

      if (decoded.type !== 'refresh') {
        return null;
      }

      return { userId: decoded.userId };
    } catch (error) {
      return null;
    }
  }

  // Refresh access token
  async refreshAccessToken(refreshToken: string, userData: any): Promise<TokenPair | null> {
    const refreshPayload = await this.verifyRefreshToken(refreshToken);
    if (!refreshPayload) {
      return null;
    }

    const newPayload: Omit<JWTPayload, 'iat' | 'exp'> = {
      userId: userData.id,
      email: userData.email,
      role: userData.role,
      permissions: userData.permissions || []
    };

    return this.generateTokenPair(newPayload);
  }

  // Blacklist token (for logout)
  blacklistToken(token: string): void {
    this.blacklistedTokens.add(token);
    
    // Clean up old tokens periodically
    setTimeout(() => {
      this.blacklistedTokens.delete(token);
    }, 7 * 24 * 60 * 60 * 1000); // 7 days
  }

  // Hash password
  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, this.config.bcryptRounds);
  }

  // Verify password
  async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  // Check login attempts and lockout
  checkLoginAttempts(identifier: string): { allowed: boolean; remainingAttempts: number } {
    const attempts = this.loginAttempts.get(identifier);
    
    if (!attempts) {
      return { allowed: true, remainingAttempts: this.config.maxLoginAttempts };
    }

    const timeSinceLastAttempt = Date.now() - attempts.lastAttempt.getTime();
    
    if (attempts.count >= this.config.maxLoginAttempts) {
      if (timeSinceLastAttempt < this.config.lockoutDuration) {
        return { allowed: false, remainingAttempts: 0 };
      } else {
        // Reset attempts after lockout period
        this.loginAttempts.delete(identifier);
        return { allowed: true, remainingAttempts: this.config.maxLoginAttempts };
      }
    }

    return { 
      allowed: true, 
      remainingAttempts: this.config.maxLoginAttempts - attempts.count 
    };
  }

  // Record failed login attempt
  recordFailedAttempt(identifier: string): void {
    const attempts = this.loginAttempts.get(identifier);
    
    if (attempts) {
      attempts.count++;
      attempts.lastAttempt = new Date();
    } else {
      this.loginAttempts.set(identifier, {
        count: 1,
        lastAttempt: new Date()
      });
    }
  }

  // Clear login attempts (on successful login)
  clearLoginAttempts(identifier: string): void {
    this.loginAttempts.delete(identifier);
  }

  // Generate secure random string
  generateSecureRandom(length: number = 32): string {
    return crypto.randomBytes(length).toString('hex');
  }

  // Generate OTP
  generateOTP(length: number = 6): string {
    const digits = '0123456789';
    let otp = '';
    for (let i = 0; i < length; i++) {
      otp += digits[Math.floor(Math.random() * digits.length)];
    }
    return otp;
  }

  // Hash OTP for storage
  async hashOTP(otp: string): Promise<string> {
    return crypto.createHash('sha256').update(otp).digest('hex');
  }

  // Verify OTP
  async verifyOTP(otp: string, hash: string): Promise<boolean> {
    const hashedOTP = await this.hashOTP(otp);
    return hashedOTP === hash;
  }
}

// Middleware for JWT authentication
export const authenticateToken = (authService: JWTAuthService) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader && authHeader.split(' ')[1];

      if (!token) {
        return res.status(401).json({ 
          error: 'Access token required',
          code: 'MISSING_TOKEN'
        });
      }

      const payload = await authService.verifyAccessToken(token);
      
      if (!payload) {
        return res.status(401).json({ 
          error: 'Invalid or expired token',
          code: 'INVALID_TOKEN'
        });
      }

      // Add user info to request
      req.user = {
        id: payload.userId,
        email: payload.email,
        role: payload.role,
        permissions: payload.permissions
      };

      next();
    } catch (error) {
      return res.status(401).json({ 
        error: 'Authentication failed',
        code: 'AUTH_FAILED'
      });
    }
  };
};

// Middleware for optional authentication
export const optionalAuth = (authService: JWTAuthService) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader && authHeader.split(' ')[1];

      if (token) {
        const payload = await authService.verifyAccessToken(token);
        if (payload) {
          req.user = {
            id: payload.userId,
            email: payload.email,
            role: payload.role,
            permissions: payload.permissions
          };
        }
      }

      next();
    } catch (error) {
      next();
    }
  };
};

// Rate limiting middleware
export const rateLimit = (windowMs: number, maxRequests: number) => {
  const requests = new Map<string, { count: number; resetTime: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const windowStart = now - windowMs;

    // Clean old entries
    for (const [ip, data] of requests.entries()) {
      if (data.resetTime < windowStart) {
        requests.delete(ip);
      }
    }

    const current = requests.get(key);
    
    if (!current) {
      requests.set(key, { count: 1, resetTime: now });
      return next();
    }

    if (current.count >= maxRequests) {
      return res.status(429).json({
        error: 'Too many requests',
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfter: Math.ceil((current.resetTime + windowMs - now) / 1000)
      });
    }

    current.count++;
    next();
  };
};

export default JWTAuthService;
