import express from 'express';
import { Logger, RedisClient, authenticateToken, errorHandler, CustomError } from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig } from '../../../shared/types';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';

interface TurnServer {
  id: string;
  hostname: string;
  port: number;
  protocol: 'udp' | 'tcp' | 'tls';
  username: string;
  credential: string;
  realm: string;
  isActive: boolean;
  region: string;
  load: number;
  lastHealthCheck: Date;
}

interface TurnCredential {
  username: string;
  password: string;
  ttl: number;
  expiresAt: Date;
  userId?: string;
  sessionId?: string;
}

class TurnStunService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private turnServers: Map<string, TurnServer>;
  private stunServers: string[];

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Turn-Stun-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.turnServers = new Map();
    this.stunServers = [];

    this.initializeServers();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
    this.setupHealthChecks();
  }

  private initializeServers(): void {
    // Initialize STUN servers
    this.stunServers = [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun3.l.google.com:19302',
      'stun:stun4.l.google.com:19302'
    ];

    // Initialize TURN servers
    const turnConfigs = [
      {
        id: 'turn-us-east-1',
        hostname: process.env.TURN_HOST_US_EAST || 'turn-us-east.infliq.com',
        port: parseInt(process.env.TURN_PORT_US_EAST || '3478'),
        protocol: 'udp' as const,
        region: 'us-east-1',
        realm: 'infliq.com'
      },
      {
        id: 'turn-us-west-2',
        hostname: process.env.TURN_HOST_US_WEST || 'turn-us-west.infliq.com',
        port: parseInt(process.env.TURN_PORT_US_WEST || '3478'),
        protocol: 'udp' as const,
        region: 'us-west-2',
        realm: 'infliq.com'
      },
      {
        id: 'turn-eu-west-1',
        hostname: process.env.TURN_HOST_EU_WEST || 'turn-eu-west.infliq.com',
        port: parseInt(process.env.TURN_PORT_EU_WEST || '3478'),
        protocol: 'udp' as const,
        region: 'eu-west-1',
        realm: 'infliq.com'
      },
      {
        id: 'turn-ap-southeast-1',
        hostname: process.env.TURN_HOST_AP_SOUTHEAST || 'turn-ap-southeast.infliq.com',
        port: parseInt(process.env.TURN_PORT_AP_SOUTHEAST || '3478'),
        protocol: 'udp' as const,
        region: 'ap-southeast-1',
        realm: 'infliq.com'
      }
    ];

    turnConfigs.forEach(config => {
      const turnServer: TurnServer = {
        ...config,
        username: '',
        credential: '',
        isActive: true,
        load: 0,
        lastHealthCheck: new Date()
      };
      this.turnServers.set(config.id, turnServer);
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '1mb' }));
    this.app.use(express.urlencoded({ extended: true }));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'TURN/STUN Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        activeTurnServers: Array.from(this.turnServers.values()).filter(s => s.isActive).length,
        stunServers: this.stunServers.length
      });
    });

    // Get ICE servers configuration
    this.app.get('/ice-servers', authenticateToken, this.getIceServers.bind(this));
    
    // Get TURN credentials
    this.app.post('/turn-credentials', authenticateToken, this.getTurnCredentials.bind(this));
    
    // Get STUN servers
    this.app.get('/stun-servers', authenticateToken, this.getStunServers.bind(this));
    
    // Get optimal TURN server
    this.app.post('/optimal-turn', authenticateToken, this.getOptimalTurnServer.bind(this));
    
    // Report TURN server usage
    this.app.post('/turn-usage', authenticateToken, this.reportTurnUsage.bind(this));
    
    // Admin endpoints
    this.app.get('/admin/servers', authenticateToken, this.getServerStatus.bind(this));
    this.app.post('/admin/servers/:serverId/toggle', authenticateToken, this.toggleServer.bind(this));
    this.app.get('/admin/metrics', authenticateToken, this.getMetrics.bind(this));
  }

  private async getIceServers(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { region, sessionId } = req.query;

      // Get optimal TURN server for user's region
      const optimalTurnServer = await this.getOptimalTurnServerForRegion(region as string || 'us-east-1');
      
      // Generate TURN credentials
      const turnCredentials = await this.generateTurnCredentials(userId, sessionId as string);

      const iceServers = [
        // STUN servers
        ...this.stunServers.map(url => ({ urls: url })),
        
        // TURN servers
        {
          urls: `${optimalTurnServer.protocol}:${optimalTurnServer.hostname}:${optimalTurnServer.port}`,
          username: turnCredentials.username,
          credential: turnCredentials.password,
          credentialType: 'password'
        }
      ];

      // Add backup TURN servers
      const backupServers = await this.getBackupTurnServers(optimalTurnServer.region);
      for (const server of backupServers) {
        const backupCredentials = await this.generateTurnCredentials(userId, sessionId as string, server.id);
        iceServers.push({
          urls: `${server.protocol}:${server.hostname}:${server.port}`,
          username: backupCredentials.username,
          credential: backupCredentials.password,
          credentialType: 'password'
        });
      }

      res.json({
        iceServers,
        primaryTurnServer: optimalTurnServer.id,
        region: optimalTurnServer.region,
        expiresAt: turnCredentials.expiresAt,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Get ICE servers error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getTurnCredentials(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { serverId, sessionId, ttl } = req.body;

      const server = this.turnServers.get(serverId);
      if (!server) {
        throw new CustomError('TURN server not found', 404, 'SERVER_NOT_FOUND');
      }

      const credentials = await this.generateTurnCredentials(userId, sessionId, serverId, ttl);

      res.json({
        serverId,
        username: credentials.username,
        password: credentials.password,
        expiresAt: credentials.expiresAt,
        ttl: credentials.ttl
      });

    } catch (error) {
      this.logger.error('Get TURN credentials error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getStunServers(req: express.Request, res: express.Response): Promise<void> {
    try {
      res.json({
        stunServers: this.stunServers,
        timestamp: new Date()
      });
    } catch (error) {
      this.logger.error('Get STUN servers error', { error: error.message });
      throw error;
    }
  }

  private async getOptimalTurnServer(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { region, clientIP, sessionId } = req.body;

      const optimalServer = await this.selectOptimalTurnServer(region, clientIP);
      const credentials = await this.generateTurnCredentials(userId, sessionId, optimalServer.id);

      res.json({
        server: {
          id: optimalServer.id,
          hostname: optimalServer.hostname,
          port: optimalServer.port,
          protocol: optimalServer.protocol,
          region: optimalServer.region
        },
        credentials: {
          username: credentials.username,
          password: credentials.password,
          expiresAt: credentials.expiresAt
        },
        selectionReason: this.getSelectionReason(optimalServer, region, clientIP)
      });

    } catch (error) {
      this.logger.error('Get optimal TURN server error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async reportTurnUsage(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { serverId, bytesReceived, bytesSent, duration, success } = req.body;

      const server = this.turnServers.get(serverId);
      if (!server) {
        throw new CustomError('TURN server not found', 404, 'SERVER_NOT_FOUND');
      }

      // Update server load
      server.load = Math.min(100, server.load + (success ? 5 : 10));
      this.turnServers.set(serverId, server);

      // Store usage metrics
      await this.db('turn_usage_metrics').insert({
        id: uuidv4(),
        user_id: userId,
        server_id: serverId,
        bytes_received: bytesReceived,
        bytes_sent: bytesSent,
        duration: duration,
        success: success,
        timestamp: new Date()
      });

      // Update Redis cache for real-time metrics
      await this.redis.incr(`turn_server:${serverId}:usage_count`);
      await this.redis.expire(`turn_server:${serverId}:usage_count`, 3600);

      res.json({ success: true, message: 'Usage reported successfully' });

    } catch (error) {
      this.logger.error('Report TURN usage error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getServerStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const servers = Array.from(this.turnServers.values()).map(server => ({
        id: server.id,
        hostname: server.hostname,
        port: server.port,
        protocol: server.protocol,
        region: server.region,
        isActive: server.isActive,
        load: server.load,
        lastHealthCheck: server.lastHealthCheck
      }));

      res.json({
        servers,
        stunServers: this.stunServers,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Get server status error', { error: error.message });
      throw error;
    }
  }

  private async toggleServer(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { serverId } = req.params;
      const { enabled } = req.body;

      const server = this.turnServers.get(serverId);
      if (!server) {
        throw new CustomError('TURN server not found', 404, 'SERVER_NOT_FOUND');
      }

      server.isActive = enabled;
      this.turnServers.set(serverId, server);

      // Update database
      await this.db('turn_servers')
        .where({ id: serverId })
        .update({ is_active: enabled, updated_at: new Date() });

      this.logger.info('TURN server toggled', { serverId, enabled });
      res.json({ success: true, message: `Server ${enabled ? 'enabled' : 'disabled'} successfully` });

    } catch (error) {
      this.logger.error('Toggle server error', { error: error.message, serverId: req.params.serverId });
      throw error;
    }
  }

  private async getMetrics(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { period = '1h' } = req.query;

      // Get usage metrics from database
      const metrics = await this.db('turn_usage_metrics')
        .where('timestamp', '>=', this.getPeriodStart(period as string))
        .select('server_id')
        .count('* as usage_count')
        .sum('bytes_received as total_bytes_received')
        .sum('bytes_sent as total_bytes_sent')
        .sum('duration as total_duration')
        .groupBy('server_id');

      // Get Redis metrics
      const redisMetrics = {};
      for (const serverId of this.turnServers.keys()) {
        const usageCount = await this.redis.get(`turn_server:${serverId}:usage_count`) || 0;
        redisMetrics[serverId] = { usageCount: parseInt(usageCount) };
      }

      res.json({
        period,
        databaseMetrics: metrics,
        redisMetrics,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Get metrics error', { error: error.message });
      throw error;
    }
  }

  // Helper methods
  private async generateTurnCredentials(
    userId: string, 
    sessionId?: string, 
    serverId?: string, 
    ttl: number = 3600
  ): Promise<TurnCredential> {
    const timestamp = Math.floor(Date.now() / 1000) + ttl;
    const username = `${timestamp}:${userId}${sessionId ? `:${sessionId}` : ''}`;
    
    // Generate password using HMAC-SHA1
    const secret = process.env['TURN_SECRET'];
    if (!secret) {
      throw new Error('TURN_SECRET is not configured');
    }
    const password = crypto
      .createHmac('sha1', secret)
      .update(username)
      .digest('base64');

    const credential: TurnCredential = {
      username,
      password,
      ttl,
      expiresAt: new Date(timestamp * 1000),
      userId,
      sessionId
    };

    // Store credential in Redis for validation
    const credentialKey = `turn_credential:${username}`;
    await this.redis.setex(credentialKey, ttl, JSON.stringify(credential));

    return credential;
  }

  private async getOptimalTurnServerForRegion(region: string): Promise<TurnServer> {
    const regionServers = Array.from(this.turnServers.values())
      .filter(server => server.region === region && server.isActive)
      .sort((a, b) => a.load - b.load);

    if (regionServers.length === 0) {
      // Fallback to any available server
      const availableServers = Array.from(this.turnServers.values())
        .filter(server => server.isActive)
        .sort((a, b) => a.load - b.load);
      
      if (availableServers.length === 0) {
        throw new CustomError('No TURN servers available', 503, 'NO_SERVERS_AVAILABLE');
      }
      
      return availableServers[0];
    }

    return regionServers[0];
  }

  private async getBackupTurnServers(primaryRegion: string): Promise<TurnServer[]> {
    return Array.from(this.turnServers.values())
      .filter(server => server.region !== primaryRegion && server.isActive)
      .sort((a, b) => a.load - b.load)
      .slice(0, 2); // Return top 2 backup servers
  }

  private async selectOptimalTurnServer(region?: string, clientIP?: string): Promise<TurnServer> {
    // If region is specified, try to use servers from that region
    if (region) {
      const regionServer = await this.getOptimalTurnServerForRegion(region);
      if (regionServer) {
        return regionServer;
      }
    }

    // If client IP is provided, try to determine region
    if (clientIP) {
      const detectedRegion = await this.detectRegionFromIP(clientIP);
      if (detectedRegion) {
        const regionServer = await this.getOptimalTurnServerForRegion(detectedRegion);
        if (regionServer) {
          return regionServer;
        }
      }
    }

    // Fallback to least loaded server
    const availableServers = Array.from(this.turnServers.values())
      .filter(server => server.isActive)
      .sort((a, b) => a.load - b.load);

    if (availableServers.length === 0) {
      throw new CustomError('No TURN servers available', 503, 'NO_SERVERS_AVAILABLE');
    }

    return availableServers[0];
  }

  private async detectRegionFromIP(clientIP: string): Promise<string | null> {
    // Simple IP-based region detection
    // In production, you might want to use a GeoIP service
    const ipParts = clientIP.split('.');
    if (ipParts.length === 4) {
      const firstOctet = parseInt(ipParts[0]);
      
      if (firstOctet >= 1 && firstOctet <= 50) return 'us-east-1';
      if (firstOctet >= 51 && firstOctet <= 100) return 'us-west-2';
      if (firstOctet >= 101 && firstOctet <= 150) return 'eu-west-1';
      if (firstOctet >= 151 && firstOctet <= 200) return 'ap-southeast-1';
    }
    
    return null;
  }

  private getSelectionReason(server: TurnServer, region?: string, clientIP?: string): string {
    if (region && server.region === region) {
      return 'Selected based on requested region';
    }
    
    if (clientIP) {
      return 'Selected based on client IP geolocation';
    }
    
    return 'Selected based on server load';
  }

  private getPeriodStart(period: string): Date {
    const now = new Date();
    switch (period) {
      case '1h': return new Date(now.getTime() - 60 * 60 * 1000);
      case '24h': return new Date(now.getTime() - 24 * 60 * 60 * 1000);
      case '7d': return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      case '30d': return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      default: return new Date(now.getTime() - 60 * 60 * 1000);
    }
  }

  private setupHealthChecks(): void {
    // Health check TURN servers every 30 seconds
    setInterval(async () => {
      for (const [serverId, server] of this.turnServers.entries()) {
        try {
          // Simple health check - in production, you'd ping the actual TURN server
          const isHealthy = await this.pingTurnServer(server);
          
          if (!isHealthy && server.isActive) {
            this.logger.warn('TURN server health check failed', { serverId, hostname: server.hostname });
            server.load = Math.min(100, server.load + 20);
          } else if (isHealthy) {
            server.load = Math.max(0, server.load - 5);
          }
          
          server.lastHealthCheck = new Date();
          this.turnServers.set(serverId, server);
          
        } catch (error) {
          this.logger.error('TURN server health check error', { serverId, error: error.message });
        }
      }
    }, 30000);

    // Reduce server load over time
    setInterval(() => {
      for (const [serverId, server] of this.turnServers.entries()) {
        if (server.isActive) {
          server.load = Math.max(0, server.load - 1);
          this.turnServers.set(serverId, server);
        }
      }
    }, 60000); // Every minute
  }

  private async pingTurnServer(server: TurnServer): Promise<boolean> {
    // Simple ping implementation - in production, use proper TURN server health check
    try {
      const { spawn } = require('child_process');
      const ping = spawn('ping', ['-c', '1', server.hostname]);
      
      return new Promise((resolve) => {
        ping.on('close', (code) => {
          resolve(code === 0);
        });
        
        ping.on('error', () => {
          resolve(false);
        });
        
        // Timeout after 5 seconds
        setTimeout(() => {
          ping.kill();
          resolve(false);
        }, 5000);
      });
    } catch (error) {
      return false;
    }
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3018;
    
    this.app.listen(port, () => {
      this.logger.info(`TURN/STUN Service started on port ${port}`, {
        environment: this.config.environment,
        version: process.env.npm_package_version || '1.0.0',
        turnServers: this.turnServers.size,
        stunServers: this.stunServers.length
      });
    });

    // Graceful shutdown
    process.on('SIGTERM', () => {
      this.logger.info('SIGTERM received, shutting down gracefully');
      process.exit(0);
    });

    process.on('SIGINT', () => {
      this.logger.info('SIGINT received, shutting down gracefully');
      process.exit(0);
    });
  }
}

export default TurnStunService;
