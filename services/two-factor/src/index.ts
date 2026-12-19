import express from 'express';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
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

interface TwoFactorSetup {
  secret: string;
  qrCodeUrl: string;
  backupCodes: string[];
}

interface TwoFactorVerification {
  isValid: boolean;
  backupCodeUsed?: boolean;
}

class TwoFactorService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Two-Factor-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Two-Factor-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Two-Factor Authentication Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Two-factor authentication routes
    this.app.post('/setup', authenticateToken, this.setupTwoFactor.bind(this));
    this.app.post('/verify', authenticateToken, this.verifyTwoFactor.bind(this));
    this.app.post('/enable', authenticateToken, this.enableTwoFactor.bind(this));
    this.app.post('/disable', authenticateToken, this.disableTwoFactor.bind(this));
    this.app.get('/status', authenticateToken, this.getTwoFactorStatus.bind(this));
    
    // Backup codes
    this.app.get('/backup-codes', authenticateToken, this.getBackupCodes.bind(this));
    this.app.post('/backup-codes/regenerate', authenticateToken, this.regenerateBackupCodes.bind(this));
    this.app.post('/backup-codes/verify', authenticateToken, this.verifyBackupCode.bind(this));
    
    // Recovery
    this.app.post('/recovery', this.initiateRecovery.bind(this));
    this.app.post('/recovery/verify', this.verifyRecovery.bind(this));
    
    // Trusted devices
    this.app.get('/trusted-devices', authenticateToken, this.getTrustedDevices.bind(this));
    this.app.post('/trusted-devices/add', authenticateToken, this.addTrustedDevice.bind(this));
    this.app.delete('/trusted-devices/:deviceId', authenticateToken, this.removeTrustedDevice.bind(this));
  }

  private async setupTwoFactor(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check if 2FA is already enabled
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (user.two_factor_enabled) {
        throw new CustomError('Two-factor authentication is already enabled', 400, '2FA_ALREADY_ENABLED');
      }

      // Generate secret
      const secret = speakeasy.generateSecret({
        name: `Infliq (${user.email})`,
        issuer: 'Infliq',
        length: 32
      });

      // Generate QR code
      const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url!);

      // Generate backup codes
      const backupCodes = this.generateBackupCodes();

      // Store temporary setup data
      const setupData: TwoFactorSetup = {
        secret: secret.base32,
        qrCodeUrl,
        backupCodes
      };

      // Store in Redis temporarily (expires in 10 minutes)
      await this.redis.setex(`2fa_setup:${userId}`, 600, JSON.stringify(setupData));

      // Store backup codes in database (hashed)
      const hashedBackupCodes = backupCodes.map(code => this.hashBackupCode(code));
      await this.db('two_factor_backup_codes').insert(
        hashedBackupCodes.map(code => ({
          user_id: userId,
          code_hash: code,
          used: false,
          created_at: new Date()
        }))
      );

      this.logger.info('2FA setup initiated', { userId });
      res.json({
        secret: secret.base32,
        qrCodeUrl,
        backupCodes,
        message: 'Two-factor authentication setup initiated. Scan the QR code with your authenticator app.'
      });

    } catch (error) {
      this.logger.error('Setup 2FA error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyTwoFactor(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code } = req.body;
      const userId = req.user!.userId;

      if (!code) {
        throw new CustomError('Verification code is required', 400, 'MISSING_CODE');
      }

      // Get user's 2FA secret
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user.two_factor_enabled || !user.two_factor_secret) {
        throw new CustomError('Two-factor authentication is not enabled', 400, '2FA_NOT_ENABLED');
      }

      // Verify TOTP code
      const verified = speakeasy.totp.verify({
        secret: user.two_factor_secret,
        encoding: 'base32',
        token: code,
        window: 2 // Allow 2 time steps before/after current time
      });

      if (!verified) {
        // Log failed attempt
        await this.logFailedAttempt(userId, req.ip || 'unknown', req.get('User-Agent') || 'unknown');
        throw new CustomError('Invalid verification code', 400, 'INVALID_CODE');
      }

      // Check if device is trusted
      const deviceId = this.generateDeviceId(req.ip || 'unknown', req.get('User-Agent') || 'unknown');
      const isTrustedDevice = await this.isTrustedDevice(userId, deviceId);

      if (!isTrustedDevice) {
        // Add to trusted devices if not already trusted
        await this.addTrustedDeviceToDatabase(userId, deviceId, req.ip || 'unknown', req.get('User-Agent') || 'unknown');
      }

      this.logger.info('2FA verification successful', { userId, deviceId });
      res.json({ 
        success: true, 
        message: 'Two-factor authentication verified successfully',
        trustedDevice: !isTrustedDevice
      });

    } catch (error) {
      this.logger.error('Verify 2FA error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async enableTwoFactor(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code } = req.body;
      const userId = req.user!.userId;

      if (!code) {
        throw new CustomError('Verification code is required', 400, 'MISSING_CODE');
      }

      // Get setup data from Redis
      const setupDataStr = await this.redis.get(`2fa_setup:${userId}`);
      if (!setupDataStr) {
        throw new CustomError('Two-factor setup session expired. Please start setup again.', 400, 'SETUP_EXPIRED');
      }

      const setupData: TwoFactorSetup = JSON.parse(setupDataStr);

      // Verify the code
      const verified = speakeasy.totp.verify({
        secret: setupData.secret,
        encoding: 'base32',
        token: code,
        window: 2
      });

      if (!verified) {
        throw new CustomError('Invalid verification code', 400, 'INVALID_CODE');
      }

      // Enable 2FA for user
      await this.db('users')
        .where({ id: userId })
        .update({
          two_factor_enabled: true,
          two_factor_secret: setupData.secret,
          updated_at: new Date()
        });

      // Clean up setup data
      await this.redis.del(`2fa_setup:${userId}`);

      // Log activity
      await this.logTwoFactorActivity(userId, 'enabled', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('2FA enabled successfully', { userId });
      res.json({ 
        success: true, 
        message: 'Two-factor authentication enabled successfully',
        backupCodes: setupData.backupCodes
      });

    } catch (error) {
      this.logger.error('Enable 2FA error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async disableTwoFactor(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code, password } = req.body;
      const userId = req.user!.userId;

      if (!code || !password) {
        throw new CustomError('Verification code and password are required', 400, 'MISSING_FIELDS');
      }

      // Verify password
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const bcrypt = require('bcryptjs');
      const isValidPassword = await bcrypt.compare(password, user.password_hash);
      if (!isValidPassword) {
        throw new CustomError('Invalid password', 400, 'INVALID_PASSWORD');
      }

      // Verify 2FA code or backup code
      const verification = await this.verifyTwoFactorCode(user, code);
      if (!verification.isValid) {
        throw new CustomError('Invalid verification code', 400, 'INVALID_CODE');
      }

      // Disable 2FA
      await this.db('users')
        .where({ id: userId })
        .update({
          two_factor_enabled: false,
          two_factor_secret: null,
          updated_at: new Date()
        });

      // Remove all backup codes
      await this.db('two_factor_backup_codes')
        .where({ user_id: userId })
        .del();

      // Remove all trusted devices
      await this.db('trusted_devices')
        .where({ user_id: userId })
        .del();

      // Log activity
      await this.logTwoFactorActivity(userId, 'disabled', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('2FA disabled successfully', { userId });
      res.json({ success: true, message: 'Two-factor authentication disabled successfully' });

    } catch (error) {
      this.logger.error('Disable 2FA error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getTwoFactorStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const trustedDevicesCount = await this.db('trusted_devices')
        .where({ user_id: userId })
        .count('* as count')
        .first();

      const backupCodesCount = await this.db('two_factor_backup_codes')
        .where({ user_id: userId, used: false })
        .count('* as count')
        .first();

      res.json({
        enabled: user.two_factor_enabled,
        trustedDevicesCount: parseInt(trustedDevicesCount.count as string),
        backupCodesCount: parseInt(backupCodesCount.count as string),
        lastEnabled: user.two_factor_enabled_at
      });

    } catch (error) {
      this.logger.error('Get 2FA status error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getBackupCodes(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const backupCodes = await this.db('two_factor_backup_codes')
        .where({ user_id: userId, used: false })
        .select('id', 'created_at')
        .orderBy('created_at', 'desc');

      res.json({
        backupCodes: backupCodes.map((code: any) => ({
          id: code.id,
          createdAt: code.created_at
        })),
        count: backupCodes.length
      });

    } catch (error) {
      this.logger.error('Get backup codes error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async regenerateBackupCodes(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Generate new backup codes
      const backupCodes = this.generateBackupCodes();

      // Remove old backup codes
      await this.db('two_factor_backup_codes')
        .where({ user_id: userId })
        .del();

      // Store new backup codes
      const hashedBackupCodes = backupCodes.map(code => this.hashBackupCode(code));
      await this.db('two_factor_backup_codes').insert(
        hashedBackupCodes.map(code => ({
          user_id: userId,
          code_hash: code,
          used: false,
          created_at: new Date()
        }))
      );

      // Log activity
      await this.logTwoFactorActivity(userId, 'backup_codes_regenerated', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Backup codes regenerated', { userId });
      res.json({ 
        success: true, 
        message: 'Backup codes regenerated successfully',
        backupCodes
      });

    } catch (error) {
      this.logger.error('Regenerate backup codes error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyBackupCode(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code } = req.body;
      const userId = req.user!.userId;

      if (!code) {
        throw new CustomError('Backup code is required', 400, 'MISSING_CODE');
      }

      const hashedCode = this.hashBackupCode(code);
      const backupCode = await this.db('two_factor_backup_codes')
        .where({ user_id: userId, code_hash: hashedCode, used: false })
        .first();

      if (!backupCode) {
        throw new CustomError('Invalid backup code', 400, 'INVALID_BACKUP_CODE');
      }

      // Mark backup code as used
      await this.db('two_factor_backup_codes')
        .where({ id: backupCode.id })
        .update({ used: true, used_at: new Date() });

      // Log activity
      await this.logTwoFactorActivity(userId, 'backup_code_used', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Backup code verified', { userId, backupCodeId: backupCode.id });
      res.json({ success: true, message: 'Backup code verified successfully' });

    } catch (error) {
      this.logger.error('Verify backup code error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async initiateRecovery(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email } = req.body;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user || !user.two_factor_enabled) {
        // Don't reveal if user exists or has 2FA enabled
        res.json({ success: true, message: 'If the account exists and has 2FA enabled, recovery instructions have been sent.' });
        return;
      }

      // Generate recovery code
      const recoveryCode = this.generateRecoveryCode();
      
      // Store recovery code temporarily
      await this.redis.setex(`2fa_recovery:${user.id}`, 1800, recoveryCode); // 30 minutes

      // TODO: Send recovery email
      this.logger.info('2FA recovery initiated', { userId: user.id, email });

      res.json({ success: true, message: 'Recovery instructions have been sent to your email.' });

    } catch (error) {
      this.logger.error('Initiate recovery error', { error: error.message });
      throw error;
    }
  }

  private async verifyRecovery(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email, recoveryCode, newPassword } = req.body;

      if (!email || !recoveryCode || !newPassword) {
        throw new CustomError('Email, recovery code, and new password are required', 400, 'MISSING_FIELDS');
      }

      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Verify recovery code
      const storedCode = await this.redis.get(`2fa_recovery:${user.id}`);
      if (!storedCode || storedCode !== recoveryCode) {
        throw new CustomError('Invalid recovery code', 400, 'INVALID_RECOVERY_CODE');
      }

      // Hash new password
      const bcrypt = require('bcryptjs');
      const passwordHash = await bcrypt.hash(newPassword, 12);

      // Update password and disable 2FA
      await this.db('users')
        .where({ id: user.id })
        .update({
          password_hash: passwordHash,
          two_factor_enabled: false,
          two_factor_secret: null,
          updated_at: new Date()
        });

      // Clean up recovery code
      await this.redis.del(`2fa_recovery:${user.id}`);

      // Log activity
      await this.logTwoFactorActivity(user.id, 'recovery_completed', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('2FA recovery completed', { userId: user.id });
      res.json({ success: true, message: 'Account recovered successfully. Two-factor authentication has been disabled.' });

    } catch (error) {
      this.logger.error('Verify recovery error', { error: error.message });
      throw error;
    }
  }

  private async getTrustedDevices(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const devices = await this.db('trusted_devices')
        .where({ user_id: userId })
        .orderBy('last_used', 'desc');

      res.json(devices);

    } catch (error) {
      this.logger.error('Get trusted devices error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async addTrustedDevice(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { deviceName } = req.body;

      const deviceId = this.generateDeviceId(req.ip || 'unknown', req.get('User-Agent') || 'unknown');
      
      await this.addTrustedDeviceToDatabase(userId, deviceId, req.ip || 'unknown', req.get('User-Agent') || 'unknown', deviceName);

      this.logger.info('Trusted device added', { userId, deviceId });
      res.json({ success: true, message: 'Device added to trusted devices' });

    } catch (error) {
      this.logger.error('Add trusted device error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async removeTrustedDevice(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { deviceId } = req.params;
      const userId = req.user!.userId;

      await this.db('trusted_devices')
        .where({ id: deviceId, user_id: userId })
        .del();

      this.logger.info('Trusted device removed', { userId, deviceId });
      res.json({ success: true, message: 'Device removed from trusted devices' });

    } catch (error) {
      this.logger.error('Remove trusted device error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private generateBackupCodes(): string[] {
    const codes = [];
    for (let i = 0; i < 10; i++) {
      codes.push(Math.random().toString(36).substr(2, 8).toUpperCase());
    }
    return codes;
  }

  private generateRecoveryCode(): string {
    return Math.random().toString(36).substr(2, 12).toUpperCase();
  }

  private hashBackupCode(code: string): string {
    const crypto = require('crypto');
    return crypto.createHash('sha256').update(code).digest('hex');
  }

  private generateDeviceId(ipAddress: string, userAgent: string): string {
    const crypto = require('crypto');
    const hash = crypto.createHash('md5').update(userAgent).digest('hex').substr(0, 8);
    return `${ipAddress}_${hash}`;
  }

  private async verifyTwoFactorCode(user: any, code: string): Promise<TwoFactorVerification> {
    // Try TOTP first
    if (user.two_factor_secret) {
      const verified = speakeasy.totp.verify({
        secret: user.two_factor_secret,
        encoding: 'base32',
        token: code,
        window: 2
      });

      if (verified) {
        return { isValid: true };
      }
    }

    // Try backup code
    const hashedCode = this.hashBackupCode(code);
    const backupCode = await this.db('two_factor_backup_codes')
      .where({ user_id: user.id, code_hash: hashedCode, used: false })
      .first();

    if (backupCode) {
      // Mark as used
      await this.db('two_factor_backup_codes')
        .where({ id: backupCode.id })
        .update({ used: true, used_at: new Date() });

      return { isValid: true, backupCodeUsed: true };
    }

    return { isValid: false };
  }

  private async isTrustedDevice(userId: string, deviceId: string): Promise<boolean> {
    const device = await this.db('trusted_devices')
      .where({ user_id: userId, device_id: deviceId })
      .first();

    return !!device;
  }

  private async addTrustedDeviceToDatabase(userId: string, deviceId: string, ipAddress: string, userAgent: string, deviceName?: string): Promise<void> {
    await this.db('trusted_devices').insert({
      user_id: userId,
      device_id: deviceId,
      device_name: deviceName || 'Unknown Device',
      ip_address: ipAddress,
      user_agent: userAgent,
      last_used: new Date(),
      created_at: new Date()
    });
  }

  private async logFailedAttempt(userId: string, ipAddress: string, userAgent: string): Promise<void> {
    await this.db('security_events').insert({
      id: this.generateId(),
      user_id: userId,
      event_type: 'failed_2fa',
      description: 'Failed two-factor authentication attempt',
      ip_address: ipAddress,
      user_agent: userAgent,
      resolved: false,
      timestamp: new Date()
    });
  }

  private async logTwoFactorActivity(userId: string, action: string, ipAddress: string, userAgent: string): Promise<void> {
    await this.db('account_activities').insert({
      id: this.generateId(),
      user_id: userId,
      activity_type: 'security_event',
      description: `Two-factor authentication ${action}`,
      ip_address: ipAddress,
      user_agent: userAgent,
      timestamp: new Date(),
      severity: 'medium'
    });
  }

  private generateId(): string {
    return Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3011;
    
    this.app.listen(port, () => {
      this.logger.info(`Two-Factor Authentication Service started on port ${port}`, {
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

export default TwoFactorService;
