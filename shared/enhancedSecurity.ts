/**
 * Enhanced Security Middleware - ALL FIXES APPLIED
 * Includes: CSRF, Token Rotation, Redis Rate Limiting, CSP Nonce, Better Error Handling
 */

import { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import crypto from 'crypto';
import { generateCSRFToken, validateCSRFToken } from './csrfProtection';
import { refreshTokenMiddleware } from './tokenRotation';
import { authRateLimiter, apiRateLimiter, uploadRateLimiter } from './redisRateLimiter';
import mongoSanitize from 'express-mongo-sanitize';

/**
 * Generate CSP nonce for each request
 */
export const generateNonce = (req: Request, res: Response, next: NextFunction) => {
  res.locals.nonce = crypto.randomBytes(16).toString('base64');
  next();
};

/**
 * Enhanced Helmet configuration with CSP nonce
 */
export const enhancedHelmetConfig = (req: Request, res: Response, next: NextFunction) => {
  const nonce = res.locals.nonce;

  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          `'nonce-${nonce}'`,
          // Remove 'unsafe-inline'
          "https://cdn.jsdelivr.net",
        ],
        styleSrc: [
          "'self'",
          `'nonce-${nonce}'`,
          "https://fonts.googleapis.com",
        ],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "https:", "blob:"],
        connectSrc: ["'self'", "wss:", "https:"],
        mediaSrc: ["'self'", "https:", "blob:"],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    noSniff: true,
    xssFilter: true,
    referrerPolicy: {
      policy: 'strict-origin-when-cross-origin',
    },
    crossOriginEmbedderPolicy: true,
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    dnsPrefetchControl: { allow: false },
    frameguard: { action: 'deny' },
    hidePoweredBy: true,
    ieNoOpen: true,
    permittedCrossDomainPolicies: { permittedPolicies: 'none' },
  })(req, res, next);
};

/**
 * Enhanced CORS configuration
 */
export const enhancedCorsOptions = {
  origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
    const allowedOrigins = [
      'https://infliq.com',
      'https://www.infliq.com',
      'https://app.infliq.com',
      'https://api.infliq.com',
      // Add your production domains
    ];

    // Allow development
    if (process.env.NODE_ENV === 'development') {
      allowedOrigins.push('http://localhost:3000', 'http://localhost:8081');
    }

    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  optionsSuccessStatus: 200,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Device-ID',
    'X-CSRF-Token',
    'X-Session-ID',
  ],
  exposedHeaders: [
    'X-RateLimit-Limit',
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
    'X-CSRF-Token',
  ],
  maxAge: 86400,
};

/**
 * Improved error handler - No sensitive info in production
 */
export const enhancedErrorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
  const isDev = process.env.NODE_ENV === 'development';

  // Log error (in production, send to monitoring service)
  console.error('[Security Error]', {
    error: err.message,
    path: req.path,
    method: req.method,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    ...(isDev && { stack: err.stack }),
  });

  // Generic error messages for production
  const statusCode = err.statusCode || 500;
  const errorMessages: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
  };

  res.status(statusCode).json({
    error: errorMessages[statusCode] || 'An error occurred',
    message: isDev ? err.message : 'Please try again later',
    code: err.code || 'ERROR',
    ...(isDev && { stack: err.stack, details: err }),
  });
};

/**
 * Subresource Integrity (SRI) helper
 */
export const generateSRIHash = async (url: string): Promise<string> => {
  try {
    const response = await fetch(url);
    const content = await response.text();
    
    const hash = crypto.createHash('sha384').update(content).digest('base64');
    return `sha384-${hash}`;
  } catch (error) {
    console.error('[SRI] Error generating hash:', error);
    return '';
  }
};

/**
 * Add SRI hashes to response
 */
export const addSRIHeaders = (req: Request, res: Response, next: NextFunction) => {
  // Example: Add SRI hashes for common CDN resources
  res.locals.sri = {
    // These should be pre-computed and cached
    jquery: 'sha384-/xUj+3OJU5yExlq6GSYGSHk7tPXikynS7ogEvDej/m4=',
    bootstrap: 'sha384-Gn5384xqQ1aoWXA+058RXPxPg6fy4IWvTNh0E263XmFcJlSAwiGgFAW/dAiS6JXm',
  };
  next();
};

/**
 * Complete security middleware stack
 */
export const completeSecurityMiddleware = [
  // 1. Generate nonce for CSP
  generateNonce,

  // 2. Enhanced Helmet with CSP nonce
  enhancedHelmetConfig,

  // 3. CORS
  cors(enhancedCorsOptions),

  // 4. General API rate limiting (Redis-based)
  apiRateLimiter,

  // 5. MongoDB injection prevention
  mongoSanitize({
    replaceWith: '_',
    onSanitize: ({ req, key }) => {
      console.warn(`[Security] Sanitized potentially malicious content in ${key}`);
    },
  }),

  // 6. CSRF token generation (for GET requests)
  generateCSRFToken,

  // 7. SRI headers
  addSRIHeaders,
];

/**
 * Auth-specific security middleware
 */
export const authSecurityMiddleware = [
  generateNonce,
  enhancedHelmetConfig,
  cors(enhancedCorsOptions),
  authRateLimiter, // Strict rate limiting for auth
  mongoSanitize(),
];

/**
 * State-changing operations middleware (POST, PUT, DELETE)
 */
export const stateChangeSecurityMiddleware = [
  ...completeSecurityMiddleware,
  validateCSRFToken, // Validate CSRF for state changes
];

/**
 * Upload security middleware
 */
export const uploadSecurityMiddleware = [
  generateNonce,
  enhancedHelmetConfig,
  cors(enhancedCorsOptions),
  uploadRateLimiter, // Token bucket for uploads
  mongoSanitize(),
  validateCSRFToken,
];

/**
 * Export token rotation endpoint
 */
export const tokenRefreshEndpoint = refreshTokenMiddleware;

/**
 * Security headers check middleware
 */
export const securityHeadersCheck = (req: Request, res: Response, next: NextFunction) => {
  // Verify required security headers are present
  const requiredHeaders = [
    'X-Content-Type-Options',
    'X-Frame-Options',
    'Strict-Transport-Security',
  ];

  const missingHeaders = requiredHeaders.filter(
    header => !res.getHeader(header.toLowerCase())
  );

  if (missingHeaders.length > 0 && process.env.NODE_ENV === 'development') {
    console.warn('[Security] Missing headers:', missingHeaders);
  }

  next();
};

export default {
  completeSecurityMiddleware,
  authSecurityMiddleware,
  stateChangeSecurityMiddleware,
  uploadSecurityMiddleware,
  tokenRefreshEndpoint,
  enhancedErrorHandler,
  generateSRIHash,
};

