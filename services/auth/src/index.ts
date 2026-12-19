import express from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { 
  Logger, 
  RedisClient, 
  JWTUtil, 
  authenticateToken, 
  errorHandler, 
  requestLogger,
  hashPassword,
  comparePassword,
  generateOTP,
  isValidEmail,
  isValidPhone,
  CustomError
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig, User, LoginResponse, RegisterResponse, AuthToken, OTPData } from '../../../shared/types';
import { CodeDelivery } from './codeDelivery';
import { createLoginGuard } from '../../../lib/loginAttempts.js';

type Handler = (req: express.Request, res: express.Response) => Promise<void>;

class AuthService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private delivery: CodeDelivery;
  private loginGuard = createLoginGuard();

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Auth-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.delivery = new CodeDelivery(config);
    
    JWTUtil.initialize(config.jwt.secret, config.jwt.secret + '_refresh');
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Auth-Service'));
  }

  // Express 4 does not catch rejected promises; without this a thrown CustomError leaves the request hanging.
  private route(handler: Handler): express.RequestHandler {
    return (req, res, next) => {
      handler.call(this, req, res).catch(next);
    };
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Auth Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Authentication routes
    this.app.post('/login', this.route(this.login));
    this.app.post('/register', this.route(this.register));
    this.app.post('/refresh-token', this.route(this.refreshToken));
    this.app.post('/logout', authenticateToken, this.route(this.logout));
    
    // OTP routes
    this.app.post('/send-otp', this.route(this.sendOTP));
    this.app.post('/verify-otp', this.route(this.verifyOTP));
    this.app.post('/resend-otp', this.route(this.resendOTP));
    this.app.post('/login-otp', this.route(this.loginWithOTP));
    this.app.post('/register-otp', this.route(this.registerWithOTP));
    
    // Password reset routes
    this.app.post('/forgot-password', this.route(this.forgotPassword));
    this.app.post('/verify-reset-code', this.route(this.verifyResetCode));
    this.app.post('/reset-password', this.route(this.resetPassword));
    this.app.post('/change-password', authenticateToken, this.route(this.changePassword));
    
    // Email verification routes
    this.app.post('/send-email-verification', authenticateToken, this.route(this.sendEmailVerification));
    this.app.post('/verify-email', authenticateToken, this.route(this.verifyEmail));
    
    // Phone verification routes
    this.app.post('/send-phone-verification', authenticateToken, this.route(this.sendPhoneVerification));
    this.app.post('/verify-phone', authenticateToken, this.route(this.verifyPhone));
    
    // Two-factor authentication routes
    this.app.post('/enable-2fa', authenticateToken, this.route(this.enable2FA));
    this.app.post('/verify-2fa', authenticateToken, this.route(this.verify2FA));
    this.app.post('/disable-2fa', authenticateToken, this.route(this.disable2FA));

    // Guest session route (M2.6)
    this.app.post('/guest/session', this.route(this.createGuestSession));
  }

  private async createGuestSession(req: express.Request, res: express.Response): Promise<void> {
    const guestId = `guest_${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const token = crypto.randomBytes(32).toString('hex');

    res.status(201).json({
      success: true,
      data: {
        token,
        expiresAt,
        user: {
          id: guestId,
          username: `guest_${guestId.slice(6, 14)}`,
          name: 'Guest',
          role: 'guest',
          isGuest: true,
          scope: ['read:public'],
        },
      },
    });
  }

  private async login(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        throw new CustomError('Email and password are required', 400, 'MISSING_CREDENTIALS');
      }

      if (!isValidEmail(email)) {
        throw new CustomError('Invalid email format', 400, 'INVALID_EMAIL');
      }

      const attemptKey = `${String(email).trim().toLowerCase()}|${req.ip || ''}`;
      try {
        this.loginGuard.assert(attemptKey);
      } catch {
        throw new CustomError('Too many login attempts. Try again later.', 429, 'ACCOUNT_LOCKED');
      }

      // Find user by email
      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user) {
        this.loginGuard.failure(attemptKey);
        throw new CustomError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
      }

      // Check if account is active
      if (user.account_status !== 'active') {
        throw new CustomError('Account is suspended or deleted', 403, 'ACCOUNT_INACTIVE');
      }

      // Verify password
      const isValidPassword = await comparePassword(password, user.password_hash);
      if (!isValidPassword) {
        this.loginGuard.failure(attemptKey);
        throw new CustomError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
      }
      this.loginGuard.success(attemptKey);

      // Generate tokens
      const tokenPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (15 * 60), // 15 minutes
        type: 'access'
      };

      const refreshPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60), // 7 days
        type: 'refresh'
      };

      const token = JWTUtil.generateToken(tokenPayload);
      const refreshToken = JWTUtil.generateRefreshToken(refreshPayload);

      // Store refresh token in database
      await this.storeRefreshToken(user.id, refreshToken, req);

      // Update last seen
      await this.db('users')
        .where({ id: user.id })
        .update({ 
          last_seen: new Date(),
          is_online: true
        });

      // Remove password hash from response
      const { password_hash, ...userWithoutPassword } = user;

      const response: LoginResponse = {
        token,
        accessToken: token,
        refreshToken,
        user: userWithoutPassword,
        expiresIn: 15 * 60 // 15 minutes
      };

      this.logger.info('User logged in successfully', { userId: user.id, email: user.email });
      res.json(response);

    } catch (error) {
      this.logger.error('Login error', { error: error.message, email: req.body.email });
      throw error;
    }
  }

  private async register(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { username, email, password, name } = req.body;

      if (!username || !email || !password || !name) {
        throw new CustomError('All fields are required', 400, 'MISSING_FIELDS');
      }

      if (!isValidEmail(email)) {
        throw new CustomError('Invalid email format', 400, 'INVALID_EMAIL');
      }

      if (password.length < 8) {
        throw new CustomError('Password must be at least 8 characters long', 400, 'WEAK_PASSWORD');
      }

      // Check if user already exists
      const existingUser = await this.db('users')
        .where({ email })
        .orWhere({ username })
        .first();

      if (existingUser) {
        throw new CustomError('User already exists with this email or username', 409, 'USER_EXISTS');
      }

      // Hash password
      const passwordHash = await hashPassword(password);

      // Create user
      const [user] = await this.db('users')
        .insert({
          username,
          email,
          password_hash: passwordHash,
          name,
          account_status: 'active'
        })
        .returning('*');

      // Generate tokens
      const tokenPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (15 * 60),
        type: 'access'
      };

      const refreshPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60),
        type: 'refresh'
      };

      const token = JWTUtil.generateToken(tokenPayload);
      const refreshToken = JWTUtil.generateRefreshToken(refreshPayload);

      // Store refresh token
      await this.storeRefreshToken(user.id, refreshToken, req);

      // Remove password hash from response
      const { password_hash, ...userWithoutPassword } = user;

      const response: RegisterResponse = {
        token,
        accessToken: token,
        refreshToken,
        user: userWithoutPassword,
        expiresIn: 15 * 60
      };

      this.logger.info('User registered successfully', { userId: user.id, email: user.email });
      res.json(response);

    } catch (error) {
      this.logger.error('Registration error', { error: error.message, email: req.body.email });
      throw error;
    }
  }

  private async refreshToken(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { refreshToken } = req.body;

      if (!refreshToken) {
        throw new CustomError('Refresh token is required', 400, 'MISSING_REFRESH_TOKEN');
      }

      // Verify refresh token
      const decoded = JWTUtil.verifyRefreshToken(refreshToken);

      // Check if refresh token exists in database
      const storedToken = await this.findRefreshToken(decoded.userId, refreshToken);

      if (!storedToken) {
        throw new CustomError('Invalid refresh token', 401, 'INVALID_REFRESH_TOKEN');
      }

      // Check if token is expired
      if (new Date() > storedToken.expires_at) {
        await this.deleteRefreshToken(refreshToken);
        throw new CustomError('Refresh token expired', 401, 'REFRESH_TOKEN_EXPIRED');
      }

      // Generate new access token
      const tokenPayload: AuthToken = {
        userId: decoded.userId,
        email: decoded.email,
        username: decoded.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (15 * 60),
        type: 'access'
      };

      const newToken = JWTUtil.generateToken(tokenPayload);
      const rotatedRefresh = JWTUtil.generateRefreshToken({
        userId: decoded.userId,
        email: decoded.email,
        username: decoded.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60),
        type: 'refresh'
      });
      await this.deleteRefreshToken(refreshToken);
      await this.storeRefreshToken(decoded.userId, rotatedRefresh, req);

      res.json({
        token: newToken,
        accessToken: newToken,
        refreshToken: rotatedRefresh,
        expiresIn: 15 * 60
      });

    } catch (error) {
      this.logger.error('Refresh token error', { error: error.message });
      throw error;
    }
  }

  private async logout(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { refreshToken } = req.body;

      // Remove refresh token from database
      if (refreshToken) {
        await this.deleteRefreshToken(refreshToken);
      }

      // Update user online status
      await this.db('users')
        .where({ id: req.user!.userId })
        .update({ is_online: false });

      this.logger.info('User logged out', { userId: req.user!.userId });
      res.json({ success: true, message: 'Logged out successfully' });

    } catch (error) {
      this.logger.error('Logout error', { error: error.message });
      throw error;
    }
  }

  private async sendOTP(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { phoneNumber } = req.body;

      if (!phoneNumber) {
        throw new CustomError('Phone number is required', 400, 'MISSING_PHONE');
      }

      if (!isValidPhone(phoneNumber)) {
        throw new CustomError('Invalid phone number format', 400, 'INVALID_PHONE');
      }

      if (!this.delivery.smsConfigured) {
        throw new CustomError('SMS delivery is not configured', 503, 'SMS_NOT_CONFIGURED');
      }

      // Generate OTP
      const otpCode = generateOTP(6);
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

      // Store OTP in database
      await this.db('otps').insert({
        phone_number: phoneNumber,
        code: otpCode,
        expires_at: expiresAt,
        attempts: 0
      });

      // Store OTP in Redis for faster access
      await this.redis.set(`otp:${phoneNumber}`, JSON.stringify({
        code: otpCode,
        expiresAt: expiresAt.toISOString(),
        attempts: 0
      }), 300); // 5 minutes TTL

      await this.delivery.sms(phoneNumber, `Your Infliq code is ${otpCode}. It expires in 5 minutes.`);
      this.logger.info('OTP sent', { phoneSuffix: String(phoneNumber).slice(-4) });

      res.json({
        success: true,
        message: 'OTP sent successfully'
      });

    } catch (error) {
      this.logger.error('Send OTP error', { error: error.message, phoneNumber: req.body.phoneNumber });
      throw error;
    }
  }

  private async verifyOTP(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { phoneNumber, otpCode } = req.body;

      if (!phoneNumber || !otpCode) {
        throw new CustomError('Phone number and OTP code are required', 400, 'MISSING_OTP_DATA');
      }

      // Check OTP from Redis first
      const cachedOTP = await this.redis.get(`otp:${phoneNumber}`);
      let otpData: OTPData;

      if (cachedOTP) {
        otpData = JSON.parse(cachedOTP);
      } else {
        // Fallback to database
        const dbOTP = await this.db('otps')
          .where({ phone_number: phoneNumber })
          .first();

        if (!dbOTP) {
          throw new CustomError('OTP not found or expired', 400, 'OTP_NOT_FOUND');
        }

        otpData = {
          phoneNumber: dbOTP.phone_number,
          code: dbOTP.code,
          expiresAt: dbOTP.expires_at.toISOString(),
          attempts: dbOTP.attempts
        };
      }

      // Check if OTP is expired
      if (new Date() > new Date(otpData.expiresAt)) {
        await this.redis.del(`otp:${phoneNumber}`);
        await this.db('otps').where({ phone_number: phoneNumber }).del();
        throw new CustomError('OTP expired', 400, 'OTP_EXPIRED');
      }

      // Check attempts
      if (otpData.attempts >= 3) {
        throw new CustomError('Too many OTP attempts', 429, 'TOO_MANY_ATTEMPTS');
      }

      // Verify OTP
      if (otpCode !== otpData.code) {
        // Increment attempts
        const newAttempts = otpData.attempts + 1;
        await this.redis.set(`otp:${phoneNumber}`, JSON.stringify({
          ...otpData,
          attempts: newAttempts
        }), 300);

        await this.db('otps')
          .where({ phone_number: phoneNumber })
          .update({ attempts: newAttempts });

        throw new CustomError('Invalid OTP code', 400, 'INVALID_OTP');
      }

      // OTP is valid, clean up
      await this.redis.del(`otp:${phoneNumber}`);
      await this.db('otps').where({ phone_number: phoneNumber }).del();

      res.json({
        success: true,
        message: 'OTP verified successfully'
      });

    } catch (error) {
      this.logger.error('Verify OTP error', { error: error.message, phoneNumber: req.body.phoneNumber });
      throw error;
    }
  }

  private async resendOTP(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { phoneNumber } = req.body;

      if (!phoneNumber) {
        throw new CustomError('Phone number is required', 400, 'MISSING_PHONE');
      }

      // Clean up existing OTP
      await this.redis.del(`otp:${phoneNumber}`);
      await this.db('otps').where({ phone_number: phoneNumber }).del();

      // Send new OTP
      await this.sendOTP(req, res);

    } catch (error) {
      this.logger.error('Resend OTP error', { error: error.message, phoneNumber: req.body.phoneNumber });
      throw error;
    }
  }

  private async loginWithOTP(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { phoneNumber, otpCode } = req.body;

      if (!phoneNumber || !otpCode) {
        throw new CustomError('Phone number and OTP code are required', 400, 'MISSING_OTP_DATA');
      }

      // Verify OTP first
      const verifyReq = { body: { phoneNumber, otpCode } };
      const verifyRes = { json: () => {} };
      await this.verifyOTP(verifyReq as any, verifyRes as any);

      // Find user by phone number
      const user = await this.db('users')
        .where({ phone_number: phoneNumber })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      if (user.account_status !== 'active') {
        throw new CustomError('Account is suspended or deleted', 403, 'ACCOUNT_INACTIVE');
      }

      // Generate tokens
      const tokenPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (15 * 60),
        type: 'access'
      };

      const refreshPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60),
        type: 'refresh'
      };

      const token = JWTUtil.generateToken(tokenPayload);
      const refreshToken = JWTUtil.generateRefreshToken(refreshPayload);

      // Store refresh token
      await this.storeRefreshToken(user.id, refreshToken, req);

      // Update user status
      await this.db('users')
        .where({ id: user.id })
        .update({ 
          last_seen: new Date(),
          is_online: true
        });

      const { password_hash, ...userWithoutPassword } = user;

      const response: LoginResponse = {
        token,
        accessToken: token,
        refreshToken,
        user: userWithoutPassword,
        expiresIn: 15 * 60
      };

      this.logger.info('User logged in with OTP', { userId: user.id, phoneNumber });
      res.json(response);

    } catch (error) {
      this.logger.error('Login with OTP error', { error: error.message, phoneNumber: req.body.phoneNumber });
      throw error;
    }
  }

  private async registerWithOTP(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { username, email, password, name, phoneNumber, otpCode } = req.body;

      if (!username || !email || !password || !name || !phoneNumber || !otpCode) {
        throw new CustomError('All fields are required', 400, 'MISSING_FIELDS');
      }

      // Verify OTP first
      const verifyReq = { body: { phoneNumber, otpCode } };
      const verifyRes = { json: () => {} };
      await this.verifyOTP(verifyReq as any, verifyRes as any);

      // Check if user already exists
      const existingUser = await this.db('users')
        .where({ email })
        .orWhere({ username })
        .orWhere({ phone_number: phoneNumber })
        .first();

      if (existingUser) {
        throw new CustomError('User already exists with this email, username, or phone number', 409, 'USER_EXISTS');
      }

      // Hash password
      const passwordHash = await hashPassword(password);

      // Create user
      const [user] = await this.db('users')
        .insert({
          username,
          email,
          password_hash: passwordHash,
          name,
          phone_number: phoneNumber,
          account_status: 'active'
        })
        .returning('*');

      // Generate tokens
      const tokenPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (15 * 60),
        type: 'access'
      };

      const refreshPayload: AuthToken = {
        userId: user.id,
        email: user.email,
        username: user.username,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60),
        type: 'refresh'
      };

      const token = JWTUtil.generateToken(tokenPayload);
      const refreshToken = JWTUtil.generateRefreshToken(refreshPayload);

      // Store refresh token
      await this.storeRefreshToken(user.id, refreshToken, req);

      const { password_hash, ...userWithoutPassword } = user;

      const response: RegisterResponse = {
        token,
        accessToken: token,
        refreshToken,
        user: userWithoutPassword,
        expiresIn: 15 * 60
      };

      this.logger.info('User registered with OTP', { userId: user.id, email: user.email, phoneNumber });
      res.json(response);

    } catch (error) {
      this.logger.error('Register with OTP error', { error: error.message, email: req.body.email });
      throw error;
    }
  }

  private async forgotPassword(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email } = req.body;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      if (!isValidEmail(email)) {
        throw new CustomError('Invalid email format', 400, 'INVALID_EMAIL');
      }

      // Checked before the user lookup so the response does not reveal whether the account exists.
      if (!this.delivery.emailConfigured) {
        throw new CustomError('Email delivery is not configured', 503, 'EMAIL_NOT_CONFIGURED');
      }

      // Find user
      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user) {
        // Don't reveal if user exists or not
        res.json({ success: true, message: 'If the email exists, a reset link has been sent' });
        return;
      }

      // Generate reset code
      const resetCode = generateOTP(6);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      // Store reset code in Redis
      await this.redis.set(`reset:${email}`, JSON.stringify({
        code: resetCode,
        expiresAt: expiresAt.toISOString(),
        attempts: 0
      }), 900); // 15 minutes TTL

      await this.delivery.email(email, 'Your Infliq password reset code', `Your Infliq password reset code is ${resetCode}. It expires in 15 minutes.`);
      this.logger.info('Password reset code sent', { userId: user.id });

      res.json({ success: true, message: 'If the email exists, a reset code has been sent' });

    } catch (error) {
      this.logger.error('Forgot password error', { error: error.message, email: req.body.email });
      throw error;
    }
  }

  private async verifyResetCode(req: express.Request, res: express.Response): Promise<void> {
    const { email, code } = req.body;
    if (!email || !code) {
      throw new CustomError('Email and code are required', 400, 'MISSING_FIELDS');
    }
    const resetData = await this.redis.get(`reset:${email}`);
    if (!resetData) {
      throw new CustomError('Reset code not found or expired', 400, 'RESET_CODE_NOT_FOUND');
    }
    const parsed = JSON.parse(resetData);
    if (new Date() > new Date(parsed.expiresAt)) {
      await this.redis.del(`reset:${email}`);
      throw new CustomError('Reset code expired', 400, 'RESET_CODE_EXPIRED');
    }
    if (parsed.code !== code) {
      throw new CustomError('Invalid reset code', 400, 'INVALID_RESET_CODE');
    }
    res.json({ success: true, valid: true });
  }

  private async resetPassword(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email, code, newPassword } = req.body;

      if (!email || !code || !newPassword) {
        throw new CustomError('Email, code, and new password are required', 400, 'MISSING_FIELDS');
      }

      if (newPassword.length < 8) {
        throw new CustomError('Password must be at least 8 characters long', 400, 'WEAK_PASSWORD');
      }

      // Get reset code from Redis
      const resetData = await this.redis.get(`reset:${email}`);
      if (!resetData) {
        throw new CustomError('Reset code not found or expired', 400, 'RESET_CODE_NOT_FOUND');
      }

      const { code: storedCode, expiresAt, attempts } = JSON.parse(resetData);

      // Check if code is expired
      if (new Date() > new Date(expiresAt)) {
        await this.redis.del(`reset:${email}`);
        throw new CustomError('Reset code expired', 400, 'RESET_CODE_EXPIRED');
      }

      // Check attempts
      if (attempts >= 3) {
        throw new CustomError('Too many reset attempts', 429, 'TOO_MANY_ATTEMPTS');
      }

      // Verify code
      if (code !== storedCode) {
        const newAttempts = attempts + 1;
        await this.redis.set(`reset:${email}`, JSON.stringify({
          code: storedCode,
          expiresAt,
          attempts: newAttempts
        }), 900);

        throw new CustomError('Invalid reset code', 400, 'INVALID_RESET_CODE');
      }

      // Hash new password
      const passwordHash = await hashPassword(newPassword);

      // Update password
      await this.db('users')
        .where({ email })
        .update({ password_hash: passwordHash });

      // Clean up reset code
      await this.redis.del(`reset:${email}`);

      // Invalidate all refresh tokens
      await this.db('refresh_tokens')
        .where({ user_id: (await this.db('users').where({ email }).first()).id })
        .del();

      this.logger.info('Password reset successfully', { email });
      res.json({ success: true, message: 'Password reset successfully' });

    } catch (error) {
      this.logger.error('Reset password error', { error: error.message, email: req.body.email });
      throw error;
    }
  }

  private async changePassword(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { currentPassword, newPassword } = req.body;
      const userId = req.user!.userId;

      if (!currentPassword || !newPassword) {
        throw new CustomError('Current password and new password are required', 400, 'MISSING_PASSWORDS');
      }

      if (newPassword.length < 8) {
        throw new CustomError('New password must be at least 8 characters long', 400, 'WEAK_PASSWORD');
      }

      // Get user
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Verify current password
      const isValidPassword = await comparePassword(currentPassword, user.password_hash);
      if (!isValidPassword) {
        throw new CustomError('Current password is incorrect', 400, 'INVALID_CURRENT_PASSWORD');
      }

      // Hash new password
      const passwordHash = await hashPassword(newPassword);

      // Update password
      await this.db('users')
        .where({ id: userId })
        .update({ password_hash: passwordHash });

      // Invalidate all refresh tokens except current one
      const currentToken = req.headers.authorization?.split(' ')[1];
      await this.db('refresh_tokens')
        .where({ user_id: userId })
        .whereNot({ token: currentToken })
        .del();

      this.logger.info('Password changed successfully', { userId });
      res.json({ success: true, message: 'Password changed successfully' });

    } catch (error) {
      this.logger.error('Change password error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async sendEmailVerification(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email } = req.body;
      const userId = req.user!.userId;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      if (!isValidEmail(email)) {
        throw new CustomError('Invalid email format', 400, 'INVALID_EMAIL');
      }

      // Generate verification code
      const verificationCode = generateOTP(6);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      // Store verification code in Redis
      await this.redis.set(`email_verify:${userId}`, JSON.stringify({
        email,
        code: verificationCode,
        expiresAt: expiresAt.toISOString()
      }), 900); // 15 minutes TTL

      await this.delivery.email(email, 'Verify your Infliq email', `Your Infliq verification code is ${verificationCode}. It expires in 15 minutes.`);
      this.logger.info('Email verification code sent', { userId });

      res.json({ success: true, message: 'Verification code sent to email' });

    } catch (error) {
      this.logger.error('Send email verification error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyEmail(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code } = req.body;
      const userId = req.user!.userId;

      if (!code) {
        throw new CustomError('Verification code is required', 400, 'MISSING_CODE');
      }

      // Get verification data from Redis
      const verificationData = await this.redis.get(`email_verify:${userId}`);
      if (!verificationData) {
        throw new CustomError('Verification code not found or expired', 400, 'VERIFICATION_CODE_NOT_FOUND');
      }

      const { email, code: storedCode, expiresAt } = JSON.parse(verificationData);

      // Check if code is expired
      if (new Date() > new Date(expiresAt)) {
        await this.redis.del(`email_verify:${userId}`);
        throw new CustomError('Verification code expired', 400, 'VERIFICATION_CODE_EXPIRED');
      }

      // Verify code
      if (code !== storedCode) {
        throw new CustomError('Invalid verification code', 400, 'INVALID_VERIFICATION_CODE');
      }

      // Update user email
      await this.db('users')
        .where({ id: userId })
        .update({ email });

      // Clean up verification code
      await this.redis.del(`email_verify:${userId}`);

      this.logger.info('Email verified successfully', { userId, email });
      res.json({ success: true, message: 'Email verified successfully' });

    } catch (error) {
      this.logger.error('Verify email error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async sendPhoneVerification(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { phoneNumber } = req.body;
      const userId = req.user!.userId;

      if (!phoneNumber) {
        throw new CustomError('Phone number is required', 400, 'MISSING_PHONE');
      }

      if (!isValidPhone(phoneNumber)) {
        throw new CustomError('Invalid phone number format', 400, 'INVALID_PHONE');
      }

      // Generate verification code
      const verificationCode = generateOTP(6);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      // Store verification code in Redis
      await this.redis.set(`phone_verify:${userId}`, JSON.stringify({
        phoneNumber,
        code: verificationCode,
        expiresAt: expiresAt.toISOString()
      }), 900); // 15 minutes TTL

      await this.delivery.sms(phoneNumber, `Your Infliq verification code is ${verificationCode}. It expires in 15 minutes.`);
      this.logger.info('Phone verification code sent', { userId });

      res.json({ success: true, message: 'Verification code sent to phone' });

    } catch (error) {
      this.logger.error('Send phone verification error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyPhone(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { code } = req.body;
      const userId = req.user!.userId;

      if (!code) {
        throw new CustomError('Verification code is required', 400, 'MISSING_CODE');
      }

      // Get verification data from Redis
      const verificationData = await this.redis.get(`phone_verify:${userId}`);
      if (!verificationData) {
        throw new CustomError('Verification code not found or expired', 400, 'VERIFICATION_CODE_NOT_FOUND');
      }

      const { phoneNumber, code: storedCode, expiresAt } = JSON.parse(verificationData);

      // Check if code is expired
      if (new Date() > new Date(expiresAt)) {
        await this.redis.del(`phone_verify:${userId}`);
        throw new CustomError('Verification code expired', 400, 'VERIFICATION_CODE_EXPIRED');
      }

      // Verify code
      if (code !== storedCode) {
        throw new CustomError('Invalid verification code', 400, 'INVALID_VERIFICATION_CODE');
      }

      // Update user phone number
      await this.db('users')
        .where({ id: userId })
        .update({ phone_number: phoneNumber });

      // Clean up verification code
      await this.redis.del(`phone_verify:${userId}`);

      this.logger.info('Phone verified successfully', { userId, phoneNumber });
      res.json({ success: true, message: 'Phone verified successfully' });

    } catch (error) {
      this.logger.error('Verify phone error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // The previous flow issued a non-base32 secret and accepted any 6-digit code, so it enabled 2FA
  // without verifying anything. Enrolment stays closed until real TOTP verification exists.
  private async enable2FA(_req: express.Request, _res: express.Response): Promise<void> {
    throw new CustomError('Two-factor authentication is not available yet', 501, '2FA_NOT_AVAILABLE');
  }

  private async verify2FA(_req: express.Request, _res: express.Response): Promise<void> {
    throw new CustomError('Two-factor authentication is not available yet', 501, '2FA_NOT_AVAILABLE');
  }

  private async disable2FA(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { password } = req.body;
      const userId = req.user!.userId;

      if (!password) {
        throw new CustomError('Password is required to disable 2FA', 400, 'MISSING_PASSWORD');
      }

      // Get user
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Verify password
      const isValidPassword = await comparePassword(password, user.password_hash);
      if (!isValidPassword) {
        throw new CustomError('Password is incorrect', 400, 'INVALID_PASSWORD');
      }

      // Disable 2FA
      await this.db('users')
        .where({ id: userId })
        .update({ 
          two_factor_enabled: false,
          two_factor_secret: null
        });

      this.logger.info('2FA disabled successfully', { userId });
      res.json({ success: true, message: '2FA disabled successfully' });

    } catch (error) {
      this.logger.error('Disable 2FA error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private refreshDigest(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async storeRefreshToken(userId: string, refreshToken: string, req: express.Request): Promise<void> {
    await this.db('refresh_tokens').insert({
      user_id: userId,
      token: this.refreshDigest(refreshToken),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      device_info: req.get('User-Agent') || null
    });
  }

  private async findRefreshToken(userId: string, refreshToken: string) {
    const digest = this.refreshDigest(refreshToken);
    return this.db('refresh_tokens')
      .where({ user_id: userId })
      .whereIn('token', [digest, refreshToken])
      .first();
  }

  private async deleteRefreshToken(refreshToken: string): Promise<void> {
    const digest = this.refreshDigest(refreshToken);
    await this.db('refresh_tokens').whereIn('token', [digest, refreshToken]).del();
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3001;
    
    this.app.listen(port, () => {
      this.logger.info(`Auth Service started on port ${port}`, {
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

export default AuthService;
