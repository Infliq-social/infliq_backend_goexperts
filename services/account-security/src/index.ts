import express from 'express';
import { 
  Logger, 
  RedisClient, 
  authenticateToken, 
  errorHandler, 
  requestLogger,
  CustomError
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig } from '../../../shared/types';

interface SecuritySettings {
  loginNotifications: boolean;
  passwordChangeNotifications: boolean;
  suspiciousActivityNotifications: boolean;
  deviceLoginNotifications: boolean;
  emailChangeNotifications: boolean;
  phoneChangeNotifications: boolean;
  twoFactorRequired: boolean;
  sessionTimeout: number; // minutes
  maxFailedAttempts: number;
  lockoutDuration: number; // minutes
  requirePasswordForSensitiveActions: boolean;
  allowMultipleSessions: boolean;
}

interface SecurityAlert {
  id: string;
  userId: string;
  alertType: 'login' | 'password_change' | 'email_change' | 'phone_change' | 'suspicious_activity' | 'device_login';
  title: string;
  message: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  timestamp: Date;
  read: boolean;
  metadata?: Record<string, any>;
}

interface SecurityReport {
  totalLogins: number;
  failedLogins: number;
  suspiciousActivities: number;
  passwordChanges: number;
  emailChanges: number;
  phoneChanges: number;
  deviceLogins: number;
  lastLogin: Date;
  lastPasswordChange: Date;
  securityScore: number; // 0-100
}

class AccountSecurityService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Account-Security-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Account-Security-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Account Security Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Security settings
    this.app.get('/settings', authenticateToken, this.getSecuritySettings.bind(this));
    this.app.put('/settings', authenticateToken, this.updateSecuritySettings.bind(this));
    this.app.get('/settings/default', this.getDefaultSecuritySettings.bind(this));
    
    // Security alerts
    this.app.get('/alerts', authenticateToken, this.getSecurityAlerts.bind(this));
    this.app.get('/alerts/unread', authenticateToken, this.getUnreadAlerts.bind(this));
    this.app.post('/alerts/:alertId/read', authenticateToken, this.markAlertAsRead.bind(this));
    this.app.post('/alerts/read-all', authenticateToken, this.markAllAlertsAsRead.bind(this));
    this.app.post('/alerts', authenticateToken, this.createSecurityAlert.bind(this));
    
    // Security reports
    this.app.get('/report', authenticateToken, this.getSecurityReport.bind(this));
    this.app.get('/report/monthly', authenticateToken, this.getMonthlySecurityReport.bind(this));
    
    // Account lockout
    this.app.post('/lockout', authenticateToken, this.lockAccount.bind(this));
    this.app.post('/unlock', authenticateToken, this.unlockAccount.bind(this));
    this.app.get('/lockout/status', authenticateToken, this.getLockoutStatus.bind(this));
    
    // Session management
    this.app.get('/sessions', authenticateToken, this.getActiveSessions.bind(this));
    this.app.delete('/sessions/:sessionId', authenticateToken, this.revokeSession.bind(this));
    this.app.delete('/sessions/all', authenticateToken, this.revokeAllSessions.bind(this));
    
    // Security recommendations
    this.app.get('/recommendations', authenticateToken, this.getSecurityRecommendations.bind(this));
    this.app.post('/recommendations/:recommendationId/apply', authenticateToken, this.applyRecommendation.bind(this));
  }

  private async getSecuritySettings(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `security_settings:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const settings = await this.db('security_settings')
        .where({ user_id: userId })
        .first();

      if (!settings) {
        // Return default settings if none exist
        const defaultSettings = await this.getDefaultSecuritySettingsFromDB();
        res.json(defaultSettings);
        return;
      }

      // Remove sensitive fields
      const { id, user_id, created_at, updated_at, ...settingsData } = settings;

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(settingsData), 300);

      res.json(settingsData);

    } catch (error) {
      this.logger.error('Get security settings error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async updateSecuritySettings(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const updateData = req.body;

      // Validate settings
      const allowedFields = [
        'login_notifications', 'password_change_notifications', 'suspicious_activity_notifications',
        'device_login_notifications', 'email_change_notifications', 'phone_change_notifications',
        'two_factor_required', 'session_timeout', 'max_failed_attempts', 'lockout_duration',
        'require_password_for_sensitive_actions', 'allow_multiple_sessions'
      ];

      const filteredData = Object.keys(updateData)
        .filter(key => allowedFields.includes(key))
        .reduce((obj, key) => {
          obj[key] = updateData[key];
          return obj;
        }, {} as any);

      // Validate values
      if (filteredData.session_timeout && (filteredData.session_timeout < 5 || filteredData.session_timeout > 1440)) {
        throw new CustomError('Session timeout must be between 5 and 1440 minutes', 400, 'INVALID_SESSION_TIMEOUT');
      }

      if (filteredData.max_failed_attempts && (filteredData.max_failed_attempts < 3 || filteredData.max_failed_attempts > 10)) {
        throw new CustomError('Max failed attempts must be between 3 and 10', 400, 'INVALID_MAX_ATTEMPTS');
      }

      if (filteredData.lockout_duration && (filteredData.lockout_duration < 5 || filteredData.lockout_duration > 1440)) {
        throw new CustomError('Lockout duration must be between 5 and 1440 minutes', 400, 'INVALID_LOCKOUT_DURATION');
      }

      // Check if settings exist
      const existingSettings = await this.db('security_settings')
        .where({ user_id: userId })
        .first();

      if (existingSettings) {
        // Update existing settings
        await this.db('security_settings')
          .where({ user_id: userId })
          .update({
            ...filteredData,
            updated_at: new Date()
          });
      } else {
        // Create new settings
        await this.db('security_settings').insert({
          user_id: userId,
          ...filteredData,
          created_at: new Date(),
          updated_at: new Date()
        });
      }

      // Clear cache
      await this.redis.del(`security_settings:${userId}`);

      // Log activity
      await this.logSecurityActivity(userId, 'settings_updated', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Security settings updated', { userId, updatedFields: Object.keys(filteredData) });
      res.json({ success: true, message: 'Security settings updated successfully' });

    } catch (error) {
      this.logger.error('Update security settings error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getDefaultSecuritySettings(req: express.Request, res: express.Response): Promise<void> {
    try {
      const defaultSettings = await this.getDefaultSecuritySettingsFromDB();
      res.json(defaultSettings);
    } catch (error) {
      this.logger.error('Get default security settings error', { error: error.message });
      throw error;
    }
  }

  private async getSecurityAlerts(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const severity = req.query.severity as string;

      // Check cache first
      const cacheKey = `security_alerts:${userId}:${page}:${limit}:${severity || 'all'}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      let query = this.db('security_alerts')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc');

      if (severity) {
        query = query.where({ severity });
      }

      const alerts = await query
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      let countQuery = this.db('security_alerts').where({ user_id: userId });
      if (severity) {
        countQuery = countQuery.where({ severity });
      }
      const totalCount = await countQuery.count('* as count').first();
      const total = parseInt(totalCount.count as string);

      const response = {
        data: alerts,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get security alerts error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getUnreadAlerts(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `unread_alerts:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const alerts = await this.db('security_alerts')
        .where({ user_id: userId, read: false })
        .orderBy('timestamp', 'desc')
        .limit(50);

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(alerts), 60); // 1 minute cache

      res.json(alerts);

    } catch (error) {
      this.logger.error('Get unread alerts error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async markAlertAsRead(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { alertId } = req.params;
      const userId = req.user!.userId;

      const alert = await this.db('security_alerts')
        .where({ id: alertId, user_id: userId })
        .first();

      if (!alert) {
        throw new CustomError('Security alert not found', 404, 'ALERT_NOT_FOUND');
      }

      await this.db('security_alerts')
        .where({ id: alertId })
        .update({ 
          read: true,
          read_at: new Date()
        });

      // Clear cache
      await this.clearUserSecurityCache(userId);

      this.logger.info('Security alert marked as read', { userId, alertId });
      res.json({ success: true, message: 'Alert marked as read' });

    } catch (error) {
      this.logger.error('Mark alert as read error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async markAllAlertsAsRead(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      await this.db('security_alerts')
        .where({ user_id: userId, read: false })
        .update({ 
          read: true,
          read_at: new Date()
        });

      // Clear cache
      await this.clearUserSecurityCache(userId);

      this.logger.info('All security alerts marked as read', { userId });
      res.json({ success: true, message: 'All alerts marked as read' });

    } catch (error) {
      this.logger.error('Mark all alerts as read error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async createSecurityAlert(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { alertType, title, message, severity = 'medium', metadata } = req.body;

      if (!alertType || !title || !message) {
        throw new CustomError('Alert type, title, and message are required', 400, 'MISSING_FIELDS');
      }

      const alert: SecurityAlert = {
        id: this.generateId(),
        userId,
        alertType,
        title,
        message,
        severity,
        timestamp: new Date(),
        read: false,
        metadata
      };

      await this.db('security_alerts').insert({
        id: alert.id,
        user_id: alert.userId,
        alert_type: alert.alertType,
        title: alert.title,
        message: alert.message,
        severity: alert.severity,
        timestamp: alert.timestamp,
        read: alert.read,
        metadata: JSON.stringify(alert.metadata)
      });

      // Clear cache
      await this.clearUserSecurityCache(userId);

      this.logger.info('Security alert created', { userId, alertType, severity });
      res.json({ success: true, message: 'Security alert created successfully' });

    } catch (error) {
      this.logger.error('Create security alert error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getSecurityReport(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const days = parseInt(req.query.days as string) || 30;

      // Check cache first
      const cacheKey = `security_report:${userId}:${days}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      const report = await this.db.raw(`
        SELECT 
          COUNT(CASE WHEN activity_type = 'login' THEN 1 END) as total_logins,
          COUNT(CASE WHEN activity_type = 'security_event' AND description LIKE '%failed%' THEN 1 END) as failed_logins,
          COUNT(CASE WHEN activity_type = 'security_event' AND description LIKE '%suspicious%' THEN 1 END) as suspicious_activities,
          COUNT(CASE WHEN activity_type = 'password_change' THEN 1 END) as password_changes,
          COUNT(CASE WHEN activity_type = 'email_change' THEN 1 END) as email_changes,
          COUNT(CASE WHEN activity_type = 'phone_change' THEN 1 END) as phone_changes,
          COUNT(CASE WHEN activity_type = 'device_login' THEN 1 END) as device_logins,
          MAX(CASE WHEN activity_type = 'login' THEN timestamp END) as last_login,
          MAX(CASE WHEN activity_type = 'password_change' THEN timestamp END) as last_password_change
        FROM account_activities 
        WHERE user_id = ? AND timestamp >= ?
      `, [userId, startDate]);

      const result = report.rows[0];
      
      // Calculate security score
      const securityScore = this.calculateSecurityScore(result);

      const securityReport: SecurityReport = {
        totalLogins: parseInt(result.total_logins) || 0,
        failedLogins: parseInt(result.failed_logins) || 0,
        suspiciousActivities: parseInt(result.suspicious_activities) || 0,
        passwordChanges: parseInt(result.password_changes) || 0,
        emailChanges: parseInt(result.email_changes) || 0,
        phoneChanges: parseInt(result.phone_changes) || 0,
        deviceLogins: parseInt(result.device_logins) || 0,
        lastLogin: result.last_login,
        lastPasswordChange: result.last_password_change,
        securityScore
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(securityReport), 300);

      res.json(securityReport);

    } catch (error) {
      this.logger.error('Get security report error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getMonthlySecurityReport(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const months = parseInt(req.query.months as string) || 6;

      // Check cache first
      const cacheKey = `monthly_security_report:${userId}:${months}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const report = await this.db.raw(`
        SELECT 
          DATE_TRUNC('month', timestamp) as month,
          COUNT(CASE WHEN activity_type = 'login' THEN 1 END) as logins,
          COUNT(CASE WHEN activity_type = 'security_event' THEN 1 END) as security_events,
          COUNT(CASE WHEN activity_type = 'password_change' THEN 1 END) as password_changes
        FROM account_activities 
        WHERE user_id = ? 
        AND timestamp >= NOW() - INTERVAL '${months} months'
        GROUP BY DATE_TRUNC('month', timestamp)
        ORDER BY month DESC
      `, [userId]);

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(report.rows), 600); // 10 minutes

      res.json(report.rows);

    } catch (error) {
      this.logger.error('Get monthly security report error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async lockAccount(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { reason, duration } = req.body;

      await this.db('users')
        .where({ id: userId })
        .update({
          account_status: 'locked',
          locked_at: new Date(),
          lock_reason: reason,
          lock_duration: duration || 60, // default 60 minutes
          updated_at: new Date()
        });

      // Log activity
      await this.logSecurityActivity(userId, 'account_locked', req.ip || 'unknown', req.get('User-Agent') || 'unknown', { reason, duration });

      this.logger.info('Account locked', { userId, reason, duration });
      res.json({ success: true, message: 'Account locked successfully' });

    } catch (error) {
      this.logger.error('Lock account error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async unlockAccount(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      await this.db('users')
        .where({ id: userId })
        .update({
          account_status: 'active',
          locked_at: null,
          lock_reason: null,
          lock_duration: null,
          updated_at: new Date()
        });

      // Log activity
      await this.logSecurityActivity(userId, 'account_unlocked', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Account unlocked', { userId });
      res.json({ success: true, message: 'Account unlocked successfully' });

    } catch (error) {
      this.logger.error('Unlock account error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getLockoutStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const user = await this.db('users')
        .where({ id: userId })
        .select('account_status', 'locked_at', 'lock_reason', 'lock_duration')
        .first();

      const isLocked = user.account_status === 'locked';
      const lockExpiry = user.locked_at ? new Date(user.locked_at.getTime() + (user.lock_duration * 60 * 1000)) : null;
      const isExpired = lockExpiry ? new Date() > lockExpiry : false;

      res.json({
        isLocked: isLocked && !isExpired,
        lockReason: user.lock_reason,
        lockedAt: user.locked_at,
        lockDuration: user.lock_duration,
        lockExpiry,
        isExpired
      });

    } catch (error) {
      this.logger.error('Get lockout status error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getActiveSessions(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `active_sessions:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const sessions = await this.db('refresh_tokens')
        .where({ user_id: userId })
        .where('expires_at', '>', new Date())
        .orderBy('created_at', 'desc');

      // Process sessions
      const processedSessions = sessions.map((session: any) => ({
        id: session.id,
        deviceInfo: this.parseUserAgent(session.device_info),
        ipAddress: session.ip_address,
        createdAt: session.created_at,
        expiresAt: session.expires_at,
        isCurrent: session.id === req.headers['x-session-id'] // Assuming session ID is passed in header
      }));

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(processedSessions), 300);

      res.json(processedSessions);

    } catch (error) {
      this.logger.error('Get active sessions error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async revokeSession(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { sessionId } = req.params;
      const userId = req.user!.userId;

      await this.db('refresh_tokens')
        .where({ id: sessionId, user_id: userId })
        .del();

      // Clear cache
      await this.redis.del(`active_sessions:${userId}`);

      this.logger.info('Session revoked', { userId, sessionId });
      res.json({ success: true, message: 'Session revoked successfully' });

    } catch (error) {
      this.logger.error('Revoke session error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async revokeAllSessions(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      await this.db('refresh_tokens')
        .where({ user_id: userId })
        .del();

      // Clear cache
      await this.redis.del(`active_sessions:${userId}`);

      // Log activity
      await this.logSecurityActivity(userId, 'all_sessions_revoked', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('All sessions revoked', { userId });
      res.json({ success: true, message: 'All sessions revoked successfully' });

    } catch (error) {
      this.logger.error('Revoke all sessions error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getSecurityRecommendations(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `security_recommendations:${userId}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const recommendations = [];

      // Check 2FA
      if (!user.two_factor_enabled) {
        recommendations.push({
          id: 'enable_2fa',
          type: 'security',
          priority: 'high',
          title: 'Enable Two-Factor Authentication',
          description: 'Add an extra layer of security to your account',
          action: 'enable_2fa',
          estimatedTime: '5 minutes'
        });
      }

      // Check password strength
      if (!user.password_strength || user.password_strength < 80) {
        recommendations.push({
          id: 'strengthen_password',
          type: 'security',
          priority: 'medium',
          title: 'Strengthen Your Password',
          description: 'Your password could be stronger',
          action: 'change_password',
          estimatedTime: '2 minutes'
        });
      }

      // Check email verification
      if (!user.email_verified) {
        recommendations.push({
          id: 'verify_email',
          type: 'security',
          priority: 'medium',
          title: 'Verify Your Email Address',
          description: 'Verify your email to secure your account',
          action: 'verify_email',
          estimatedTime: '1 minute'
        });
      }

      // Check phone verification
      if (!user.phone_verified) {
        recommendations.push({
          id: 'verify_phone',
          type: 'security',
          priority: 'low',
          title: 'Verify Your Phone Number',
          description: 'Add phone verification for account recovery',
          action: 'verify_phone',
          estimatedTime: '2 minutes'
        });
      }

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(recommendations), 600); // 10 minutes

      res.json(recommendations);

    } catch (error) {
      this.logger.error('Get security recommendations error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async applyRecommendation(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { recommendationId } = req.params;
      const userId = req.user!.userId;

      // This would typically trigger the appropriate action
      // For now, just log that the recommendation was applied
      await this.logSecurityActivity(userId, 'recommendation_applied', req.ip || 'unknown', req.get('User-Agent') || 'unknown', { recommendationId });

      this.logger.info('Recommendation applied', { userId, recommendationId });
      res.json({ success: true, message: 'Recommendation applied successfully' });

    } catch (error) {
      this.logger.error('Apply recommendation error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private async getDefaultSecuritySettingsFromDB(): Promise<SecuritySettings> {
    return {
      loginNotifications: true,
      passwordChangeNotifications: true,
      suspiciousActivityNotifications: true,
      deviceLoginNotifications: true,
      emailChangeNotifications: true,
      phoneChangeNotifications: true,
      twoFactorRequired: false,
      sessionTimeout: 60, // 1 hour
      maxFailedAttempts: 5,
      lockoutDuration: 30, // 30 minutes
      requirePasswordForSensitiveActions: true,
      allowMultipleSessions: true
    };
  }

  private calculateSecurityScore(data: any): number {
    let score = 100;

    // Deduct points for failed logins
    const failedLoginRate = data.failed_logins / Math.max(data.total_logins, 1);
    if (failedLoginRate > 0.1) score -= 20;
    else if (failedLoginRate > 0.05) score -= 10;

    // Deduct points for suspicious activities
    if (data.suspicious_activities > 0) score -= data.suspicious_activities * 5;

    // Deduct points if no password change in last 90 days
    if (!data.last_password_change || new Date() - new Date(data.last_password_change) > 90 * 24 * 60 * 60 * 1000) {
      score -= 15;
    }

    return Math.max(0, Math.min(100, score));
  }

  private parseUserAgent(userAgent: string): { deviceType: string; os: string; browser: string } {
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

  private async logSecurityActivity(userId: string, activity: string, ipAddress: string, userAgent: string, metadata?: any): Promise<void> {
    await this.db('account_activities').insert({
      id: this.generateId(),
      user_id: userId,
      activity_type: 'security_event',
      description: activity,
      ip_address: ipAddress,
      user_agent: userAgent,
      metadata: JSON.stringify(metadata),
      timestamp: new Date(),
      severity: 'medium'
    });
  }

  private async clearUserSecurityCache(userId: string): Promise<void> {
    const patterns = [
      `security_settings:${userId}`,
      `security_alerts:${userId}:*`,
      `unread_alerts:${userId}`,
      `security_report:${userId}:*`,
      `monthly_security_report:${userId}:*`,
      `active_sessions:${userId}`,
      `security_recommendations:${userId}`
    ];

    for (const pattern of patterns) {
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    }
  }

  private generateId(): string {
    return Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3012;
    
    this.app.listen(port, () => {
      this.logger.info(`Account Security Service started on port ${port}`, {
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

export default AccountSecurityService;
