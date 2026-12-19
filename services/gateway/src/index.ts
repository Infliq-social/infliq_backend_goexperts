import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { createProxyMiddleware, fixRequestBody } from 'http-proxy-middleware';
import type { Server } from 'http';
import { Logger, errorHandler, requestLogger, securityHeaders, corsOptions } from '../../../shared/utils';
import { ServiceConfig } from '../../../shared/types';

const PUBLIC_API_PATHS = new Set([
  '/api/users/forgot-password',
  '/api/users/verify-forgot-password-code',
  '/api/users/reset-password',
]);

function requireGatewayAccess(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (req.method === 'OPTIONS') {
    next();
    return;
  }
  const path = req.path;
  if (
    path.startsWith('/api/auth') ||
    path.startsWith('/socket.io') ||
    path.startsWith('/uploads') ||
    PUBLIC_API_PATHS.has(path) ||
    !path.startsWith('/api/')
  ) {
    next();
    return;
  }

  const secret = process.env['JWT_SECRET'];
  if (!secret) {
    res.status(500).json({ success: false, error: 'Authentication is not configured', code: 'AUTH_NOT_CONFIGURED' });
    return;
  }
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ success: false, error: 'Access token required', code: 'TOKEN_REQUIRED' });
    return;
  }
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (typeof decoded !== 'string' && decoded['type'] === 'refresh') {
      res.status(401).json({ success: false, error: 'Refresh tokens cannot access this route', code: 'INVALID_TOKEN' });
      return;
    }
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired access token', code: 'INVALID_TOKEN' });
  }
}

function prepareProxyReq(proxyReq: Parameters<typeof fixRequestBody>[0], req: Parameters<typeof fixRequestBody>[1]): void {
  const internal = process.env.INTERNAL_SERVICE_TOKEN;
  if (internal && !proxyReq.headersSent) proxyReq.setHeader('x-internal-token', internal);
  fixRequestBody(proxyReq, req);
}

class APIGateway {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private realtimeProxy?: ReturnType<typeof createProxyMiddleware>;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('API-Gateway');
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use((req, res, next) => {
      const incoming = req.headers['x-request-id'];
      const requestId = typeof incoming === 'string' && /^[\w.-]{8,128}$/.test(incoming) ? incoming : crypto.randomUUID();
      res.setHeader('x-request-id', requestId);
      next();
    });

    if (process.env.NODE_ENV === 'production') {
      this.app.use((req, res, next) => {
        if (req.path === '/health') {
          next();
          return;
        }
        const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
        if (proto === 'http') {
          res.status(403).json({ success: false, error: 'HTTPS is required', code: 'HTTPS_REQUIRED' });
          return;
        }
        next();
      });
    }

    // Security middleware
    this.app.use(helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'"],
          imgSrc: ["'self'", "data:", "https:"],
        },
      },
      crossOriginEmbedderPolicy: false,
    }));

    this.app.use(securityHeaders);
    this.app.use(cors(corsOptions));
    this.app.use(compression());
    // Leave multipart bodies unread so the proxy can forward the file bytes.
    this.app.use((req, res, next) => {
      const type = req.headers['content-type'] || '';
      if (type.includes('multipart/form-data')) {
        next();
        return;
      }
      express.json({ limit: '10mb' })(req, res, (jsonError) => {
        if (jsonError) {
          next(jsonError);
          return;
        }
        express.urlencoded({ extended: true, limit: '10mb' })(req, res, next);
      });
    });

    // Request logging
    this.app.use(requestLogger('API-Gateway'));

    // Global rate limiting
    const globalRateLimit = rateLimit({
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: 1000, // Limit each IP to 1000 requests per windowMs
      message: 'Too many requests from this IP, please try again later.',
      standardHeaders: true,
      legacyHeaders: false,
    });
    this.app.use(globalRateLimit);

    // Trust proxy for accurate IP addresses
    this.app.set('trust proxy', 1);
  }

  private setupRoutes(): void {
    // Health check endpoint
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'API Gateway',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: process.env.npm_package_version || '1.0.0'
      });
    });

    // API documentation
    this.app.get('/docs', (req, res) => {
      res.json({
        message: 'Infliq API Documentation',
        version: '1.0.0',
        endpoints: {
          auth: '/api/auth',
          users: '/api/users',
          posts: '/api/posts',
          feed: '/api/feed',
          chat: '/api/chat',
          notifications: '/api/notifications',
          search: '/api/search',
          media: '/api/media',
          analytics: '/api/analytics'
        },
        documentation: '/docs/swagger',
        postman: '/docs/postman'
      });
    });

    // Service routing with load balancing
    this.setupServiceRoutes();

    // Catch-all route for undefined endpoints
    this.app.use('*', (req, res) => {
      res.status(404).json({
        success: false,
        error: 'Endpoint not found',
        code: 'NOT_FOUND',
        path: req.originalUrl
      });
    });
  }

  private setupServiceRoutes(): void {
    this.app.use(requireGatewayAccess);

    const authTarget = process.env.AUTH_SERVICE_URL || 'http://localhost:3001';
    const forwardAuth = (suffix: string) => createProxyMiddleware({
      target: authTarget,
      changeOrigin: true,
      proxyTimeout: 20_000,
      timeout: 20_000,
      pathRewrite: { [`^/api/users/${suffix}`]: `/${suffix === 'verify-forgot-password-code' ? 'verify-reset-code' : suffix === 'forgot-password' ? 'forgot-password' : 'reset-password'}` },
      onProxyReq: prepareProxyReq,
      onError: (_err, _req, res) => {
        const response = res as express.Response;
        if (!response.headersSent) {
          response.status(503).json({ success: false, error: 'Authentication service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
      },
    });
    this.app.use('/api/users/forgot-password', forwardAuth('forgot-password'));
    this.app.use('/api/users/verify-forgot-password-code', forwardAuth('verify-forgot-password-code'));
    this.app.use('/api/users/reset-password', forwardAuth('reset-password'));

    const services = {
      auth: process.env.AUTH_SERVICE_URL || 'http://localhost:3001',
      user: process.env.USER_SERVICE_URL || 'http://localhost:3002',
      post: process.env.POST_SERVICE_URL || 'http://localhost:3003',
      feed: process.env.FEED_SERVICE_URL || 'http://localhost:3004',
      chat: process.env.CHAT_SERVICE_URL || 'http://localhost:3005',
      notification: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3006',
      search: process.env.SEARCH_SERVICE_URL || 'http://localhost:3007',
      media: process.env.MEDIA_SERVICE_URL || 'http://localhost:3008',
      analytics: process.env.ANALYTICS_SERVICE_URL || 'http://localhost:3009',
      ghostnote: process.env.GHOSTNOTE_SERVICE_URL || 'http://localhost:3015'
    };

    // Auth service routes
    this.app.use('/api/auth', createProxyMiddleware({
      target: services.auth,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      pathRewrite: {
        '^/api/auth': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Auth service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Authentication service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      },
      onProxyReq: (proxyReq, req) => {
        prepareProxyReq(proxyReq, req);
        this.logger.debug('Proxying auth request', { 
          method: req.method, 
          path: req.path,
          target: services.auth 
        });
      }
    }));

    // User service routes
    this.app.use('/api/users', createProxyMiddleware({
      target: services.user,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/users': ''
      },
      onError: (err, req, res) => {
        this.logger.error('User service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'User service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Post service routes
    this.app.use('/api/posts', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/posts': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Post service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Post service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    this.app.use('/uploads/avatars', createProxyMiddleware({
      target: services.user,
      changeOrigin: true,
      proxyTimeout: 30_000,
      timeout: 30_000,
      onProxyReq: prepareProxyReq,
      onError: (err, req, res) => {
        this.logger.error('Avatar upload proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          message: 'User service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    this.app.use('/uploads', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      onError: (err, req, res) => {
        this.logger.error('Upload file proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Stored media is unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Feed service routes
    this.app.use('/api/feed', createProxyMiddleware({
      target: services.feed,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/feed': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Feed service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Feed service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Realtime service: direct messages, presence, 1:1 calls (REST + Socket.IO over WebSocket).
    const realtime = process.env.REALTIME_SERVICE_URL || services.chat;
    this.realtimeProxy = createProxyMiddleware(
      [
        '/socket.io',
        '/api/conversations',
        '/api/messages',
        '/api/messaging',
        '/api/chat-media',
        '/api/contacts',
        '/api/presence',
        '/api/blocks',
        '/api/reports',
        '/api/devices',
        '/api/calls',
        '/api/turn-credentials',
      ],
      {
        target: realtime,
        changeOrigin: true,
        ws: true,
        xfwd: true,
        proxyTimeout: 120_000,
        timeout: 120_000,
        // The gateway parses JSON before proxying; re-serialize it so POST bodies arrive.
        onProxyReq: prepareProxyReq,
        onError: (err, req, res) => {
          this.logger.error('Realtime service proxy error', { error: err.message, path: req.url });
          if ('status' in res && typeof res.status === 'function' && !res.headersSent) {
            res.status(503).json({ error: { code: 'UNAVAILABLE', message: 'Messaging is temporarily unavailable.' } });
          }
        },
      },
    );
    this.app.use(this.realtimeProxy);

    // Chat service routes
    this.app.use('/api/chats', createProxyMiddleware({
      target: services.chat,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/chats': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Chat service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Chat service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Notification service routes
    this.app.use('/api/notifications', createProxyMiddleware({
      target: services.notification,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/notifications': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Notification service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Notification service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Search service routes
    this.app.use('/api/search', createProxyMiddleware({
      target: services.search,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/search': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Search service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Search service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Media service routes
    this.app.use('/api/media', createProxyMiddleware({
      target: services.media,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/media': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Media service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Media service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Analytics service routes
    this.app.use('/api/analytics', createProxyMiddleware({
      target: services.analytics,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/analytics': ''
      },
      onError: (err, req, res) => {
        this.logger.error('Analytics service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Analytics service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Additional routes for frontend compatibility
    this.app.use('/api/reels', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/reels': '/reels'
      }
    }));

    this.app.use('/api/stories', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/stories': '/stories'
      }
    }));

    // Guest session routes (M2B)
    this.app.use('/api/guest', createProxyMiddleware({
      target: services.auth,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/guest': '/guest'
      },
      onError: (err, req, res) => {
        this.logger.error('Guest session proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Authentication service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Shorts routes (M2B)
    this.app.use('/api/shorts', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/shorts': '/shorts'
      },
      onError: (err, req, res) => {
        this.logger.error('Shorts service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Shorts service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    // Vision routes (M2D)
    this.app.use('/api/vision', createProxyMiddleware({
      target: services.media,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/vision': '/vision'
      },
      onError: (err, req, res) => {
        this.logger.error('Vision service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'Vision media service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));

    this.app.use('/api/products', createProxyMiddleware({
      target: services.post,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/products': '/products'
      }
    }));

    this.app.use('/api/explore', createProxyMiddleware({
      target: services.search,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/explore': '/explore'
      }
    }));

    this.app.use('/api/live', createProxyMiddleware({
      target: process.env.LIVE_SERVICE_URL || 'http://localhost:3022',
      changeOrigin: true,
      proxyTimeout: 20_000,
      timeout: 20_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: { '^/api/live': '' },
      onError: (err, req, res) => {
        this.logger.error('Live service proxy error', { error: err.message, path: req.path });
        res.status(503).json({ success: false, error: 'Live service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
      },
    }));

    this.app.use('/api/admin', createProxyMiddleware({
      target: process.env.ADMIN_SERVICE_URL || 'http://localhost:3021',
      changeOrigin: true,
      proxyTimeout: 20_000,
      timeout: 20_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: { '^/api/admin': '' },
      onError: (err, req, res) => {
        this.logger.error('Admin service proxy error', { error: err.message, path: req.path });
        res.status(503).json({ success: false, error: 'Admin service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
      },
    }));

    // GhostNote service routes
    this.app.use('/api/ghostnote', createProxyMiddleware({
      target: services.ghostnote,
      changeOrigin: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
      onProxyReq: prepareProxyReq,
      pathRewrite: {
        '^/api/ghostnote': ''
      },
      onError: (err, req, res) => {
        this.logger.error('GhostNote service proxy error', { error: err.message, path: req.path });
        res.status(503).json({
          success: false,
          error: 'GhostNote service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }
    }));
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): Server {
    const port = this.config.port || 3000;
    
    const server: Server = this.app.listen(port, () => {
      this.logger.info(`API Gateway started on port ${port}`, {
        environment: this.config.environment,
        version: process.env.npm_package_version || '1.0.0'
      });
    });
    if (this.realtimeProxy?.upgrade) server.on('upgrade', this.realtimeProxy.upgrade);

    const shutdown = (signal: string) => {
      this.logger.info(`${signal} received, shutting down gracefully`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(1), 10_000).unref();
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
    return server;
  }
}

export default APIGateway;
