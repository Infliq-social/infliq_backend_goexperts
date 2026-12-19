/**
 * CSRF Protection Middleware
 * Implements secure CSRF token generation and validation
 */

import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

interface CSRFToken {
  token: string;
  expires: number;
}

class CSRFProtectionService {
  private static instance: CSRFProtectionService;
  private tokens: Map<string, CSRFToken> = new Map();
  private readonly TOKEN_EXPIRY = 3600000; // 1 hour
  private readonly TOKEN_LENGTH = 32;

  private constructor() {
    // Clean up expired tokens periodically
    setInterval(() => this.cleanupExpiredTokens(), 300000); // Every 5 minutes
  }

  public static getInstance(): CSRFProtectionService {
    if (!CSRFProtectionService.instance) {
      CSRFProtectionService.instance = new CSRFProtectionService();
    }
    return CSRFProtectionService.instance;
  }

  /**
   * Generate CSRF token for session
   */
  generateToken(sessionId: string): string {
    const token = crypto.randomBytes(this.TOKEN_LENGTH).toString('hex');
    
    this.tokens.set(sessionId, {
      token,
      expires: Date.now() + this.TOKEN_EXPIRY,
    });

    return token;
  }

  /**
   * Validate CSRF token
   */
  validateToken(sessionId: string, token: string): boolean {
    const storedToken = this.tokens.get(sessionId);

    if (!storedToken) {
      return false;
    }

    // Check if token expired
    if (Date.now() > storedToken.expires) {
      this.tokens.delete(sessionId);
      return false;
    }

    // Constant-time comparison to prevent timing attacks
    return crypto.timingSafeEqual(
      Buffer.from(storedToken.token),
      Buffer.from(token)
    );
  }

  /**
   * Remove token after use (for extra security)
   */
  removeToken(sessionId: string): void {
    this.tokens.delete(sessionId);
  }

  /**
   * Clean up expired tokens
   */
  private cleanupExpiredTokens(): void {
    const now = Date.now();
    for (const [sessionId, tokenData] of this.tokens.entries()) {
      if (now > tokenData.expires) {
        this.tokens.delete(sessionId);
      }
    }
  }
}

const csrfService = CSRFProtectionService.getInstance();

/**
 * Middleware to generate and send CSRF token
 */
export const generateCSRFToken = (req: Request, res: Response, next: NextFunction) => {
  const sessionId = req.headers['x-session-id'] as string || req.ip || 'default';
  const token = csrfService.generateToken(sessionId);
  
  // Store token in response locals for use in templates
  res.locals.csrfToken = token;
  
  // Also send as header for API requests
  res.setHeader('X-CSRF-Token', token);
  
  next();
};

/**
 * Middleware to validate CSRF token
 */
export const validateCSRFToken = (req: Request, res: Response, next: NextFunction) => {
  // Skip validation for safe methods
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  const sessionId = req.headers['x-session-id'] as string || req.ip || 'default';
  const token = req.headers['x-csrf-token'] as string || req.body?._csrf;

  if (!token) {
    return res.status(403).json({
      error: 'CSRF token missing',
      code: 'CSRF_TOKEN_REQUIRED',
      message: 'CSRF token is required for this operation'
    });
  }

  if (!csrfService.validateToken(sessionId, token)) {
    return res.status(403).json({
      error: 'Invalid CSRF token',
      code: 'CSRF_TOKEN_INVALID',
      message: 'CSRF token is invalid or expired'
    });
  }

  next();
};

/**
 * Double Submit Cookie Pattern (alternative)
 */
export const doubleSubmitCookie = {
  generate: (req: Request, res: Response, next: NextFunction) => {
    const token = crypto.randomBytes(32).toString('hex');
    
    // Set cookie
    res.cookie('XSRF-TOKEN', token, {
      httpOnly: false, // Must be readable by JavaScript
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 3600000, // 1 hour
    });

    // Store in signed cookie for server validation
    res.cookie('XSRF-TOKEN-SERVER', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      signed: true,
      maxAge: 3600000,
    });

    next();
  },

  validate: (req: Request, res: Response, next: NextFunction) => {
    // Skip for safe methods
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return next();
    }

    const clientToken = req.headers['x-xsrf-token'] as string;
    const serverToken = req.signedCookies['XSRF-TOKEN-SERVER'];

    if (!clientToken || !serverToken) {
      return res.status(403).json({
        error: 'CSRF protection failed',
        code: 'CSRF_TOKEN_MISSING'
      });
    }

    // Constant-time comparison
    if (!crypto.timingSafeEqual(Buffer.from(clientToken), Buffer.from(serverToken))) {
      return res.status(403).json({
        error: 'CSRF protection failed',
        code: 'CSRF_TOKEN_MISMATCH'
      });
    }

    next();
  }
};

/**
 * Synchronizer Token Pattern (with session)
 */
export const synchronizerToken = {
  generate: (req: Request, res: Response, next: NextFunction) => {
    if (!req.session) {
      return next(new Error('Session required for CSRF protection'));
    }

    // Generate token if not exists
    if (!(req.session as any).csrfToken) {
      (req.session as any).csrfToken = crypto.randomBytes(32).toString('hex');
    }

    res.locals.csrfToken = (req.session as any).csrfToken;
    next();
  },

  validate: (req: Request, res: Response, next: NextFunction) => {
    // Skip for safe methods
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return next();
    }

    if (!req.session) {
      return res.status(403).json({
        error: 'Session required',
        code: 'SESSION_REQUIRED'
      });
    }

    const sessionToken = (req.session as any).csrfToken;
    const requestToken = req.headers['x-csrf-token'] as string || req.body?._csrf;

    if (!sessionToken || !requestToken) {
      return res.status(403).json({
        error: 'CSRF token missing',
        code: 'CSRF_TOKEN_MISSING'
      });
    }

    if (!crypto.timingSafeEqual(Buffer.from(sessionToken), Buffer.from(requestToken))) {
      return res.status(403).json({
        error: 'Invalid CSRF token',
        code: 'CSRF_TOKEN_INVALID'
      });
    }

    next();
  }
};

export default {
  generateCSRFToken,
  validateCSRFToken,
  doubleSubmitCookie,
  synchronizerToken,
};

