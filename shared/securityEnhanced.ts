/**
 * Enhanced Backend Security
 * Complete security middleware stack for production
 */

import { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import mongoSanitize from 'express-mongo-sanitize';
import cors from 'cors';

// CORS Configuration
export const corsOptions = {
  origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
    const allowedOrigins = [
      'https://infliq.com',
      'https://www.infliq.com',
      'https://app.infliq.com',
      'https://api.infliq.com',
      // Add your domains
    ];

    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin || allowedOrigins.includes(origin) || process.env.NODE_ENV === 'development') {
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
    'X-Device-Model',
    'X-OS-Version',
    'X-App-Version',
    'X-Platform',
    'X-Request-Signature',
    'X-Timestamp',
  ],
  exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
  maxAge: 86400, // 24 hours
};

// Helmet Configuration - Enhanced Security Headers
export const helmetConfig = {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
      connectSrc: ["'self'", 'wss:', 'https:'],
      mediaSrc: ["'self'", 'https:', 'blob:'],
      objectSrc: ["'none'"],
      frameSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: [],
    },
  },
  hsts: {
    maxAge: 31536000, // 1 year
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
  expectCt: {
    maxAge: 86400,
    enforce: true,
  },
  frameguard: { action: 'deny' },
  hidePoweredBy: true,
  ieNoOpen: true,
  permittedCrossDomainPolicies: { permittedPolicies: 'none' },
};

// Rate Limiting Configuration
export const generalRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per windowMs
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req: Request, res: Response) => {
    res.status(429).json({
      error: 'Too many requests',
      message: 'You have exceeded the rate limit. Please try again later.',
      retryAfter: Math.ceil(req.rateLimit?.resetTime ? (req.rateLimit.resetTime.getTime() - Date.now()) / 1000 : 900),
    });
  },
});

// Strict rate limiter for authentication endpoints
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // limit each IP to 5 requests per windowMs
  skipSuccessfulRequests: false,
  message: 'Too many authentication attempts, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// API rate limiter
export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60, // 60 requests per minute
  standardHeaders: true,
  legacyHeaders: false,
});

// Request Sanitization Middleware
export const sanitizeRequest = (req: Request, res: Response, next: NextFunction) => {
  // Sanitize req.body
  if (req.body && typeof req.body === 'object') {
    req.body = mongoSanitize.sanitize(req.body);
  }

  // Sanitize req.query
  if (req.query && typeof req.query === 'object') {
    req.query = mongoSanitize.sanitize(req.query);
  }

  // Sanitize req.params
  if (req.params && typeof req.params === 'object') {
    req.params = mongoSanitize.sanitize(req.params);
  }

  next();
};

// Input Validation Middleware
export const validateInput = (req: Request, res: Response, next: NextFunction) => {
  // Check for common attack patterns
  const suspiciousPatterns = [
    /<script[^>]*>.*?<\/script>/gi,
    /javascript:/gi,
    /on\w+\s*=/gi,
    /\.\.\//g,
    /union\s+select/gi,
    /drop\s+table/gi,
    /insert\s+into/gi,
    /delete\s+from/gi,
  ];

  const checkValue = (value: any): boolean => {
    if (typeof value === 'string') {
      return !suspiciousPatterns.some(pattern => pattern.test(value));
    }
    if (typeof value === 'object' && value !== null) {
      return Object.values(value).every(checkValue);
    }
    return true;
  };

  const isValid = 
    checkValue(req.body) &&
    checkValue(req.query) &&
    checkValue(req.params);

  if (!isValid) {
    return res.status(400).json({
      error: 'Invalid input',
      message: 'Your request contains invalid or potentially malicious content.',
    });
  }

  next();
};

// Request Signature Validation
export const validateRequestSignature = (req: Request, res: Response, next: NextFunction) => {
  const signature = req.headers['x-request-signature'];
  const timestamp = req.headers['x-timestamp'];

  if (!signature || !timestamp) {
    // Allow requests without signature in development
    if (process.env.NODE_ENV === 'development') {
      return next();
    }

    return res.status(401).json({
      error: 'Missing security headers',
      message: 'Request must include signature and timestamp',
    });
  }

  // Check timestamp to prevent replay attacks
  const requestTime = parseInt(timestamp as string, 10);
  const now = Date.now();
  const maxAge = 5 * 60 * 1000; // 5 minutes

  if (now - requestTime > maxAge) {
    return res.status(401).json({
      error: 'Request expired',
      message: 'Request timestamp is too old',
    });
  }

  // In production, verify signature with HMAC
  // For now, just validate format
  if (typeof signature !== 'string' || signature.length < 10) {
    return res.status(401).json({
      error: 'Invalid signature',
      message: 'Request signature is invalid',
    });
  }

  next();
};

// Device Validation Middleware
export const validateDevice = (req: Request, res: Response, next: NextFunction) => {
  const deviceId = req.headers['x-device-id'];
  const deviceModel = req.headers['x-device-model'];
  const osVersion = req.headers['x-os-version'];

  if (!deviceId) {
    return res.status(400).json({
      error: 'Missing device information',
      message: 'Device ID is required',
    });
  }

  // Store device info in request for later use
  (req as any).device = {
    id: deviceId,
    model: deviceModel,
    osVersion: osVersion,
  };

  next();
};

// IP Whitelisting for Admin Routes
export const ipWhitelist = (allowedIPs: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const clientIP = req.ip || req.socket.remoteAddress || '';
    
    if (process.env.NODE_ENV === 'development') {
      return next();
    }

    if (!allowedIPs.includes(clientIP)) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'Your IP address is not authorized to access this resource',
      });
    }

    next();
  };
};

// Request Logger with Security Events
export const securityLogger = (req: Request, res: Response, next: NextFunction) => {
  const startTime = Date.now();

  // Log request
  console.log(`[Security] ${req.method} ${req.path} from ${req.ip}`);

  // Monitor response
  res.on('finish', () => {
    const duration = Date.now() - startTime;
    const statusCode = res.statusCode;

    // Log suspicious responses
    if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
      console.warn(`[Security Alert] ${statusCode} response for ${req.method} ${req.path} from ${req.ip}`);
    }

    // Log slow requests
    if (duration > 5000) {
      console.warn(`[Performance] Slow request: ${req.method} ${req.path} took ${duration}ms`);
    }
  });

  next();
};

// Error Handler with Security
export const securityErrorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
  // Log error
  console.error('[Security Error]', {
    error: err.message,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
    path: req.path,
    method: req.method,
    ip: req.ip,
  });

  // Don't leak error details in production
  const isDevelopment = process.env.NODE_ENV === 'development';

  res.status(err.statusCode || 500).json({
    error: err.name || 'Internal Server Error',
    message: isDevelopment ? err.message : 'An error occurred processing your request',
    ...(isDevelopment && { stack: err.stack }),
  });
};

// MongoDB Injection Prevention
export const preventMongoInjection = mongoSanitize({
  replaceWith: '_',
  onSanitize: ({ req, key }) => {
    console.warn(`[Security] Potential MongoDB injection detected in ${key}`);
  },
});

// CSRF Protection Configuration
export const csrfConfig = {
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'strict' as const,
  },
};

// Export security middleware stack
export const securityMiddleware = [
  helmet(helmetConfig),
  cors(corsOptions),
  generalRateLimiter,
  preventMongoInjection,
  sanitizeRequest,
  validateInput,
  securityLogger,
];

// Export authentication security middleware
export const authSecurityMiddleware = [
  helmet(helmetConfig),
  cors(corsOptions),
  authRateLimiter,
  preventMongoInjection,
  sanitizeRequest,
  validateInput,
  validateDevice,
  securityLogger,
];

// Export API security middleware
export const apiSecurityMiddleware = [
  helmet(helmetConfig),
  cors(corsOptions),
  apiRateLimiter,
  preventMongoInjection,
  sanitizeRequest,
  validateInput,
  validateDevice,
  validateRequestSignature,
  securityLogger,
];

