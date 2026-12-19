import express from 'express';
import { 
  Logger, 
  RedisClient, 
  authenticateToken, 
  errorHandler, 
  requestLogger,
  CustomError,
  paginate
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig, PaginatedResponse } from '../../../shared/types';

interface AccountActivity {
  id: string;
  userId: string;
  activityType: 'login' | 'logout' | 'password_change' | 'email_change' | 'phone_change' | 'profile_update' | 'security_event' | 'device_login' | 'suspicious_activity';
  description: string;
  ipAddress: string;
  userAgent: string;
  deviceInfo?: {
    deviceType: string;
    os: string;
    browser: string;
    location?: string;
  };
  metadata?: Record<string, any>;
  timestamp: Date;
  severity: 'low' | 'medium' | 'high' | 'critical';
}

interface SecurityEvent {
  id: string;
  userId: string;
  eventType: 'failed_login' | 'suspicious_login' | 'password_breach' | 'account_lockout' | 'unusual_activity';
  description: string;
  ipAddress: string;
  userAgent: string;
  resolved: boolean;
  timestamp: Date;
}

class AccountActivityService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Account-Activity-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Account-Activity-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Account Activity Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Account activity routes
    this.app.get('/activity', authenticateToken, this.getAccountActivity.bind(this));
    this.app.get('/activity/recent', authenticateToken, this.getRecentActivity.bind(this));
    this.app.get('/activity/security', authenticateToken, this.getSecurityEvents.bind(this));
    this.app.post('/activity/log', authenticateToken, this.logActivity.bind(this));
    this.app.get('/activity/export', authenticateToken, this.exportActivityData.bind(this));
    
    // Security events
    this.app.get('/security-events', authenticateToken, this.getSecurityEvents.bind(this));
    this.app.post('/security-events/resolve/:eventId', authenticateToken, this.resolveSecurityEvent.bind(this));
    this.app.get('/security-events/summary', authenticateToken, this.getSecuritySummary.bind(this));
    
    // Device management
    this.app.get('/devices', authenticateToken, this.getActiveDevices.bind(this));
    this.app.post('/devices/revoke/:deviceId', authenticateToken, this.revokeDevice.bind(this));
    this.app.post('/devices/revoke-all', authenticateToken, this.revokeAllDevices.bind(this));
  }

  private async getAccountActivity(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const activityType = req.query.type as string;

      // Check cache first
      const cacheKey = `account_activity:${userId}:${page}:${limit}:${activityType || 'all'}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      let query = this.db('account_activities')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc');

      if (activityType) {
        query = query.where({ activity_type: activityType });
      }

      const activities = await query
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      let countQuery = this.db('account_activities').where({ user_id: userId });
      if (activityType) {
        countQuery = countQuery.where({ activity_type: activityType });
      }
      const totalCount = await countQuery.count('* as count').first();
      const total = parseInt(totalCount.count as string);

      const response: PaginatedResponse<AccountActivity> = {
        data: activities,
        pagination: paginate(page, limit, total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get account activity error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getRecentActivity(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const limit = parseInt(req.query.limit as string) || 10;

      // Check cache first
      const cacheKey = `recent_activity:${userId}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const activities = await this.db('account_activities')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc')
        .limit(limit);

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(activities), 60); // 1 minute cache

      res.json(activities);

    } catch (error) {
      this.logger.error('Get recent activity error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getSecurityEvents(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const resolved = req.query.resolved === 'true';

      // Check cache first
      const cacheKey = `security_events:${userId}:${page}:${limit}:${resolved}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      let query = this.db('security_events')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc');

      if (req.query.resolved !== undefined) {
        query = query.where({ resolved });
      }

      const events = await query
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      let countQuery = this.db('security_events').where({ user_id: userId });
      if (req.query.resolved !== undefined) {
        countQuery = countQuery.where({ resolved });
      }
      const totalCount = await countQuery.count('* as count').first();
      const total = parseInt(totalCount.count as string);

      const response: PaginatedResponse<SecurityEvent> = {
        data: events,
        pagination: paginate(page, limit, total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get security events error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async logActivity(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { activityType, description, metadata, severity = 'low' } = req.body;

      if (!activityType || !description) {
        throw new CustomError('Activity type and description are required', 400, 'MISSING_FIELDS');
      }

      // Parse device info from user agent
      const deviceInfo = this.parseUserAgent(req.get('User-Agent') || '');
      
      // Get location from IP (simplified)
      const location = await this.getLocationFromIP(req.ip || '');

      const activity: AccountActivity = {
        id: this.generateId(),
        userId,
        activityType,
        description,
        ipAddress: req.ip || 'unknown',
        userAgent: req.get('User-Agent') || 'unknown',
        deviceInfo: {
          ...deviceInfo,
          location
        },
        metadata,
        timestamp: new Date(),
        severity
      };

      // Insert activity
      await this.db('account_activities').insert({
        id: activity.id,
        user_id: activity.userId,
        activity_type: activity.activityType,
        description: activity.description,
        ip_address: activity.ipAddress,
        user_agent: activity.userAgent,
        device_info: JSON.stringify(activity.deviceInfo),
        metadata: JSON.stringify(activity.metadata),
        timestamp: activity.timestamp,
        severity: activity.severity
      });

      // Clear cache
      await this.clearUserActivityCache(userId);

      this.logger.info('Activity logged', { userId, activityType, description });
      res.json({ success: true, message: 'Activity logged successfully' });

    } catch (error) {
      this.logger.error('Log activity error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async exportActivityData(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const format = req.query.format as string || 'json';
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;

      let query = this.db('account_activities')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc');

      if (startDate) {
        query = query.where('timestamp', '>=', new Date(startDate));
      }
      if (endDate) {
        query = query.where('timestamp', '<=', new Date(endDate));
      }

      const activities = await query;

      if (format === 'csv') {
        // Convert to CSV format
        const csv = this.convertToCSV(activities);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="account_activity_${userId}.csv"`);
        res.send(csv);
      } else {
        // Return JSON format
        res.json({
          userId,
          exportDate: new Date().toISOString(),
          totalActivities: activities.length,
          activities
        });
      }

    } catch (error) {
      this.logger.error('Export activity data error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async resolveSecurityEvent(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { eventId } = req.params;
      const userId = req.user!.userId;

      const event = await this.db('security_events')
        .where({ id: eventId, user_id: userId })
        .first();

      if (!event) {
        throw new CustomError('Security event not found', 404, 'EVENT_NOT_FOUND');
      }

      await this.db('security_events')
        .where({ id: eventId })
        .update({ 
          resolved: true,
          resolved_at: new Date()
        });

      // Clear cache
      await this.clearUserActivityCache(userId);

      this.logger.info('Security event resolved', { userId, eventId });
      res.json({ success: true, message: 'Security event resolved successfully' });

    } catch (error) {
      this.logger.error('Resolve security event error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getSecuritySummary(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `security_summary:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const summary = await this.db.raw(`
        SELECT 
          COUNT(*) as total_events,
          COUNT(CASE WHEN resolved = false THEN 1 END) as unresolved_events,
          COUNT(CASE WHEN event_type = 'failed_login' THEN 1 END) as failed_logins,
          COUNT(CASE WHEN event_type = 'suspicious_login' THEN 1 END) as suspicious_logins,
          COUNT(CASE WHEN event_type = 'unusual_activity' THEN 1 END) as unusual_activities,
          MAX(timestamp) as last_event
        FROM security_events 
        WHERE user_id = ?
      `, [userId]);

      const result = summary.rows[0];

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(result), 300);

      res.json(result);

    } catch (error) {
      this.logger.error('Get security summary error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getActiveDevices(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `active_devices:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const devices = await this.db('account_activities')
        .where({ user_id: userId })
        .whereIn('activity_type', ['login', 'device_login'])
        .select('ip_address', 'user_agent', 'device_info', 'timestamp')
        .orderBy('timestamp', 'desc')
        .groupBy('ip_address', 'user_agent', 'device_info', 'timestamp')
        .limit(10);

      // Process devices
      const processedDevices = devices.map((device: any) => ({
        id: this.generateDeviceId(device.ip_address, device.user_agent),
        ipAddress: device.ip_address,
        userAgent: device.user_agent,
        deviceInfo: JSON.parse(device.device_info || '{}'),
        lastSeen: device.timestamp,
        isCurrent: device.ip_address === req.ip
      }));

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(processedDevices), 300);

      res.json(processedDevices);

    } catch (error) {
      this.logger.error('Get active devices error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async revokeDevice(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { deviceId } = req.params;
      const userId = req.user!.userId;

      // Parse device info from deviceId
      const [ipAddress, userAgentHash] = deviceId.split('_');
      
      // Log device revocation
      await this.db('account_activities').insert({
        id: this.generateId(),
        user_id: userId,
        activity_type: 'security_event',
        description: 'Device access revoked',
        ip_address: ipAddress,
        user_agent: userAgentHash,
        timestamp: new Date(),
        severity: 'medium'
      });

      // Clear cache
      await this.clearUserActivityCache(userId);

      this.logger.info('Device revoked', { userId, deviceId });
      res.json({ success: true, message: 'Device access revoked successfully' });

    } catch (error) {
      this.logger.error('Revoke device error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async revokeAllDevices(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Log all devices revocation
      await this.db('account_activities').insert({
        id: this.generateId(),
        user_id: userId,
        activity_type: 'security_event',
        description: 'All device access revoked',
        ip_address: req.ip || 'unknown',
        user_agent: req.get('User-Agent') || 'unknown',
        timestamp: new Date(),
        severity: 'high'
      });

      // Clear cache
      await this.clearUserActivityCache(userId);

      this.logger.info('All devices revoked', { userId });
      res.json({ success: true, message: 'All device access revoked successfully' });

    } catch (error) {
      this.logger.error('Revoke all devices error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private generateId(): string {
    return Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
  }

  private generateDeviceId(ipAddress: string, userAgent: string): string {
    const crypto = require('crypto');
    const hash = crypto.createHash('md5').update(userAgent).digest('hex').substr(0, 8);
    return `${ipAddress}_${hash}`;
  }

  private parseUserAgent(userAgent: string): { deviceType: string; os: string; browser: string } {
    // Simplified user agent parsing
    const isMobile = /Mobile|Android|iPhone|iPad/.test(userAgent);
    const isTablet = /iPad|Tablet/.test(userAgent);
    
    let deviceType = 'desktop';
    if (isTablet) deviceType = 'tablet';
    else if (isMobile) deviceType = 'mobile';

    const osMatch = userAgent.match(/(Windows|Mac|Linux|Android|iOS)/);
    const browserMatch = userAgent.match(/(Chrome|Firefox|Safari|Edge|Opera)/);
    
    return {
      deviceType,
      os: osMatch ? osMatch[1] : 'Unknown',
      browser: browserMatch ? browserMatch[1] : 'Unknown'
    };
  }

  private async getLocationFromIP(ipAddress: string): Promise<string> {
    // Simplified location detection
    // In production, use a proper IP geolocation service
    if (ipAddress === '127.0.0.1' || ipAddress === '::1') {
      return 'Local';
    }
    return 'Unknown';
  }

  private convertToCSV(data: any[]): string {
    if (data.length === 0) return '';
    
    const headers = Object.keys(data[0]);
    const csvRows = [headers.join(',')];
    
    for (const row of data) {
      const values = headers.map(header => {
        const value = row[header];
        return typeof value === 'string' ? `"${value.replace(/"/g, '""')}"` : value;
      });
      csvRows.push(values.join(','));
    }
    
    return csvRows.join('\n');
  }

  private async clearUserActivityCache(userId: string): Promise<void> {
    const patterns = [
      `account_activity:${userId}:*`,
      `recent_activity:${userId}:*`,
      `security_events:${userId}:*`,
      `security_summary:${userId}`,
      `active_devices:${userId}`
    ];

    for (const pattern of patterns) {
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    }
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3010;
    
    this.app.listen(port, () => {
      this.logger.info(`Account Activity Service started on port ${port}`, {
        environment: this.config.environment,
        version: process.env.npm_package_version || '1.0.0'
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

export default AccountActivityService;
