import express from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { 
  Logger, 
  RedisClient, 
  authenticateToken, 
  errorHandler, 
  requestLogger,
  CustomError,
  paginate,
  asyncHandler
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig, User, PaginatedResponse } from '../../../shared/types';

// These account flows previously reported success without doing anything.
function notImplemented(feature: string, _userId?: string): CustomError {
  return new CustomError(`${feature} is not available yet`, 501, 'NOT_IMPLEMENTED');
}

class UserService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private upload: multer.Multer;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('User-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMulter();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMulter(): void {
    const storage = multer.memoryStorage();
    this.upload = multer({
      storage,
      limits: {
        fileSize: 10 * 1024 * 1024, // 10MB
        files: 1
      },
      fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
          cb(null, true);
        } else {
          cb(new CustomError('Only image files are allowed', 400, 'INVALID_FILE_TYPE'));
        }
      }
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));
    this.app.use(requestLogger('User-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'User Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // User profile routes
    this.app.get('/me', authenticateToken, asyncHandler(this.getMe.bind(this)));
    this.app.put('/profile', authenticateToken, asyncHandler(this.updateProfile.bind(this)));
    this.app.get('/profile/:userId', authenticateToken, asyncHandler(this.getProfile.bind(this)));
    this.app.post('/avatar', authenticateToken, this.upload.single('avatar'), asyncHandler(this.updateAvatar.bind(this)));
    
    // Follow/Unfollow routes
    this.app.post('/follow/:userId', authenticateToken, asyncHandler(this.followUser.bind(this)));
    this.app.post('/unfollow/:userId', authenticateToken, asyncHandler(this.unfollowUser.bind(this)));
    this.app.get('/follow-requests', authenticateToken, asyncHandler(this.listFollowRequests.bind(this)));
    this.app.post('/follow-requests/:requestId/accept', authenticateToken, asyncHandler(this.acceptFollowRequest.bind(this)));
    this.app.post('/follow-requests/:requestId/reject', authenticateToken, asyncHandler(this.rejectFollowRequest.bind(this)));
    this.app.get('/:userId/following', authenticateToken, asyncHandler(this.getFollowing.bind(this)));
    this.app.get('/:userId/followers', authenticateToken, asyncHandler(this.getFollowers.bind(this)));
    
    // Password routes
    this.app.post('/change-password', authenticateToken, asyncHandler(this.changePassword.bind(this)));
    
    // Email verification routes
    this.app.post('/send-email-verification', authenticateToken, asyncHandler(this.sendEmailVerification.bind(this)));
    this.app.post('/verify-email-change', authenticateToken, asyncHandler(this.verifyEmailChange.bind(this)));
    
    // Phone verification routes
    this.app.post('/send-phone-verification', authenticateToken, asyncHandler(this.sendPhoneVerification.bind(this)));
    this.app.post('/verify-phone-change', authenticateToken, asyncHandler(this.verifyPhoneChange.bind(this)));
    
    // Password reset routes
    this.app.post('/forgot-password', asyncHandler(this.sendForgotPasswordEmail.bind(this)));
    this.app.post('/verify-forgot-password-code', asyncHandler(this.verifyForgotPasswordCode.bind(this)));
    this.app.post('/reset-password', asyncHandler(this.resetPassword.bind(this)));
    
    // Chat contacts
    this.app.get('/chat-contacts', authenticateToken, asyncHandler(this.getChatContacts.bind(this)));
    
    // User search
    this.app.get('/search', authenticateToken, asyncHandler(this.searchUsers.bind(this)));
    
    // User suggestions
    this.app.get('/suggestions', authenticateToken, asyncHandler(this.getUserSuggestions.bind(this)));
  }

  private async getMe(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `user:${userId}`;
      const cachedUser = await this.redis.get(cacheKey);
      
      if (cachedUser) {
        res.json(JSON.parse(cachedUser));
        return;
      }

      // Get user from database
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Remove sensitive data
      const { password_hash, two_factor_secret, ...userWithoutSensitive } = user;

      // Cache user data
      await this.redis.set(cacheKey, JSON.stringify(userWithoutSensitive), 300); // 5 minutes

      res.json(userWithoutSensitive);

    } catch (error) {
      this.logger.error('Get me error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async updateProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const updateData = req.body;

      // Validate update data
      const allowedFields = [
        'name', 'bio', 'location', 'website', 'phone_number', 'date_of_birth',
        'gender', 'nationality', 'occupation', 'education', 'relationship_status',
        'is_private', 'show_email', 'show_phone_number', 'show_date_of_birth',
        'show_location', 'push_notifications', 'email_notifications', 'sms_notifications'
      ];

      const filteredData = Object.keys(updateData)
        .filter(key => allowedFields.includes(key))
        .reduce((obj, key) => {
          obj[key] = updateData[key];
          return obj;
        }, {} as any);

      // Update user
      const [updatedUser] = await this.db('users')
        .where({ id: userId })
        .update({
          ...filteredData,
          updated_at: new Date()
        })
        .returning('*');

      if (!updatedUser) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Remove sensitive data
      const { password_hash, two_factor_secret, ...userWithoutSensitive } = updatedUser;

      // Update cache
      const cacheKey = `user:${userId}`;
      await this.redis.set(cacheKey, JSON.stringify(userWithoutSensitive), 300);

      this.logger.info('Profile updated', { userId, updatedFields: Object.keys(filteredData) });
      res.json(userWithoutSensitive);

    } catch (error) {
      this.logger.error('Update profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const currentUserId = req.user!.userId;

      // Check cache first
      const cacheKey = `user:${userId}`;
      const cachedUser = await this.redis.get(cacheKey);
      
      if (cachedUser) {
        const user = JSON.parse(cachedUser);
        
        // Check if user is private and not following
        if (user.is_private && userId !== currentUserId) {
          const isFollowing = await this.db('follows')
            .where({ follower_id: currentUserId, following_id: userId })
            .first();
          
          if (!isFollowing) {
            // Return limited profile for private users
            res.json({
              id: user.id,
              username: user.username,
              name: user.name,
              avatar: user.avatar,
              is_private: true,
              followers_count: user.followers_count,
              following_count: user.following_count,
              is_verified: user.is_verified
            });
            return;
          }
        }
        
        res.json(user);
        return;
      }

      // Get user from database
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Check if user is private and not following
      if (user.is_private && userId !== currentUserId) {
        const isFollowing = await this.db('follows')
          .where({ follower_id: currentUserId, following_id: userId })
          .first();
        
        if (!isFollowing) {
          // Return limited profile for private users
          const limitedProfile = {
            id: user.id,
            username: user.username,
            name: user.name,
            avatar: user.avatar,
            is_private: true,
            followers_count: user.followers_count,
            following_count: user.following_count,
            is_verified: user.is_verified
          };
          
          res.json(limitedProfile);
          return;
        }
      }

      // Remove sensitive data
      const { password_hash, two_factor_secret, ...userWithoutSensitive } = user;

      // Cache user data
      await this.redis.set(cacheKey, JSON.stringify(userWithoutSensitive), 300);

      res.json(userWithoutSensitive);

    } catch (error) {
      this.logger.error('Get profile error', { error: error.message, userId: req.params.userId });
      throw error;
    }
  }

  private async updateAvatar(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      
      if (!req.file) {
        throw new CustomError('Avatar file is required', 400, 'MISSING_FILE');
      }

      let sharp: typeof import('sharp') | null = null;
      try {
        sharp = (await import('sharp')).default;
      } catch {
        sharp = null;
      }

      let processedImage: Buffer;
      let ext = 'jpg';
      if (sharp) {
        processedImage = await sharp(req.file.buffer)
          .resize(400, 400, { fit: 'cover' })
          .jpeg({ quality: 90 })
          .toBuffer();
      } else {
        // Fallback when sharp native binary is unavailable: store original image buffer
        processedImage = req.file.buffer;
        const subtype = (req.file.mimetype.split('/')[1] || 'jpg').split(';')[0];
        ext = subtype === 'jpeg' ? 'jpg' : subtype;
      }

      // Generate unique filename
      const filename = `avatar_${userId}_${Date.now()}.${ext}`;
      const avatarDir = path.resolve(process.cwd(), 'uploads', 'avatars');
      fs.mkdirSync(avatarDir, { recursive: true });
      fs.writeFileSync(path.join(avatarDir, filename), processedImage);
      const avatarUrl = `/uploads/avatars/${filename}`;

      // Update user avatar
      const [updatedUser] = await this.db('users')
        .where({ id: userId })
        .update({ 
          avatar: avatarUrl,
          updated_at: new Date()
        })
        .returning('*');

      if (!updatedUser) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Remove sensitive data
      const { password_hash, two_factor_secret, ...userWithoutSensitive } = updatedUser;

      // Update cache
      const cacheKey = `user:${userId}`;
      await this.redis.set(cacheKey, JSON.stringify(userWithoutSensitive), 300);

      this.logger.info('Avatar updated', { userId, avatarUrl });
      res.json({ avatar: avatarUrl });

    } catch (error) {
      this.logger.error('Update avatar error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async followUser(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const followerId = req.user!.userId;

      if (userId === followerId) {
        throw new CustomError('Cannot follow yourself', 400, 'CANNOT_FOLLOW_SELF');
      }

      // Check if user exists
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Check if already following
      const existingFollow = await this.db('follows')
        .where({ follower_id: followerId, following_id: userId })
        .first();

      if (existingFollow) {
        res.json({ success: true, following: true, message: 'Already following this user' });
        return;
      }

      if (user.is_private) {
        const pending = await this.db('follow_requests')
          .where({ requester_id: followerId, target_id: userId, status: 'pending' })
          .first();
        if (!pending) {
          await this.db('follow_requests').insert({
            requester_id: followerId,
            target_id: userId,
            status: 'pending',
          });
        }
        res.json({ success: true, requested: true, following: false, message: 'Follow request sent' });
        return;
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Create follow relationship
        await trx('follows').insert({
          follower_id: followerId,
          following_id: userId
        });

        // Update follower count
        await trx('users')
          .where({ id: userId })
          .increment('followers_count', 1);

        // Update following count
        await trx('users')
          .where({ id: followerId })
          .increment('following_count', 1);
      });

      // Clear cache for both users
      await this.redis.del(`user:${userId}`);
      await this.redis.del(`user:${followerId}`);

      this.logger.info('User followed', { followerId, followingId: userId });
      res.json({ success: true, following: true, message: 'User followed successfully' });

    } catch (error) {
      this.logger.error('Follow user error', { error: error.message, userId: req.params.userId });
      throw error;
    }
  }

  private async unfollowUser(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const followerId = req.user!.userId;

      // Check if following
      const existingFollow = await this.db('follows')
        .where({ follower_id: followerId, following_id: userId })
        .first();

      if (!existingFollow) {
        throw new CustomError('Not following this user', 400, 'NOT_FOLLOWING');
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Remove follow relationship
        await trx('follows')
          .where({ follower_id: followerId, following_id: userId })
          .del();

        // Update follower count
        await trx('users')
          .where({ id: userId })
          .decrement('followers_count', 1);

        // Update following count
        await trx('users')
          .where({ id: followerId })
          .decrement('following_count', 1);
      });

      // Clear cache for both users
      await this.redis.del(`user:${userId}`);
      await this.redis.del(`user:${followerId}`);

      this.logger.info('User unfollowed', { followerId, followingId: userId });
      res.json({ success: true, message: 'User unfollowed successfully' });

    } catch (error) {
      this.logger.error('Unfollow user error', { error: error.message, userId: req.params.userId });
      throw error;
    }
  }

  private async getFollowing(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      // Check cache first
      const cacheKey = `following:${userId}:${page}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      // Get following users
      const following = await this.db('follows')
        .join('users', 'follows.following_id', 'users.id')
        .where('follows.follower_id', userId)
        .select('users.*')
        .orderBy('follows.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      const totalCount = await this.db('follows')
        .where('follower_id', userId)
        .count('* as count')
        .first();

      const total = parseInt(totalCount.count as string);

      // Remove sensitive data
      const followingUsers = following.map((user: any) => {
        const { password_hash, two_factor_secret, ...userWithoutSensitive } = user;
        return userWithoutSensitive;
      });

      const response: PaginatedResponse<User> = {
        data: followingUsers,
        pagination: paginate(page, limit, total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get following error', { error: error.message, userId: req.params.userId });
      throw error;
    }
  }

  private async getFollowers(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      // Check cache first
      const cacheKey = `followers:${userId}:${page}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      // Get followers
      const followers = await this.db('follows')
        .join('users', 'follows.follower_id', 'users.id')
        .where('follows.following_id', userId)
        .select('users.*')
        .orderBy('follows.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      const totalCount = await this.db('follows')
        .where('following_id', userId)
        .count('* as count')
        .first();

      const total = parseInt(totalCount.count as string);

      // Remove sensitive data
      const followerUsers = followers.map((user: any) => {
        const { password_hash, two_factor_secret, ...userWithoutSensitive } = user;
        return userWithoutSensitive;
      });

      const response: PaginatedResponse<User> = {
        data: followerUsers,
        pagination: paginate(page, limit, total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get followers error', { error: error.message, userId: req.params.userId });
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
      const bcrypt = require('bcryptjs');
      const isValidPassword = await bcrypt.compare(currentPassword, user.password_hash);
      if (!isValidPassword) {
        throw new CustomError('Current password is incorrect', 400, 'INVALID_CURRENT_PASSWORD');
      }

      // Hash new password
      const passwordHash = await bcrypt.hash(newPassword, 12);

      // Update password
      await this.db('users')
        .where({ id: userId })
        .update({ 
          password_hash: passwordHash,
          updated_at: new Date()
        });

      // Clear user cache
      await this.redis.del(`user:${userId}`);

      this.logger.info('Password changed', { userId });
      res.json({ success: true, message: 'Password changed successfully' });

    } catch (error) {
      this.logger.error('Change password error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async sendEmailVerification(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { email } = req.body;
      const userId = req.user!.userId;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      throw notImplemented('Email verification', userId);

    } catch (error) {
      this.logger.error('Send email verification error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyEmailChange(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { newEmail, verificationCode } = req.body;
      const userId = req.user!.userId;

      if (!newEmail || !verificationCode) {
        throw new CustomError('New email and verification code are required', 400, 'MISSING_FIELDS');
      }

      throw notImplemented('Email change', userId);

    } catch (error) {
      this.logger.error('Verify email change error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async sendPhoneVerification(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { phoneNumber } = req.body;
      const userId = req.user!.userId;

      if (!phoneNumber) {
        throw new CustomError('Phone number is required', 400, 'MISSING_PHONE');
      }

      throw notImplemented('Phone verification', userId);

    } catch (error) {
      this.logger.error('Send phone verification error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async verifyPhoneChange(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { newPhoneNumber, verificationCode } = req.body;
      const userId = req.user!.userId;

      if (!newPhoneNumber || !verificationCode) {
        throw new CustomError('New phone number and verification code are required', 400, 'MISSING_FIELDS');
      }

      throw notImplemented('Phone number change', userId);

    } catch (error) {
      this.logger.error('Verify phone change error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async sendForgotPasswordEmail(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { email } = req.body;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      throw notImplemented('Password reset email');

    } catch (error) {
      this.logger.error('Send forgot password email error', { error: error.message });
      throw error;
    }
  }

  private async verifyForgotPasswordCode(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { email, code } = req.body;

      if (!email || !code) {
        throw new CustomError('Email and code are required', 400, 'MISSING_FIELDS');
      }

      throw notImplemented('Password reset code verification');

    } catch (error) {
      this.logger.error('Verify forgot password code error', { error: error.message });
      throw error;
    }
  }

  private async resetPassword(req: express.Request, _res: express.Response): Promise<void> {
    try {
      const { email, code, newPassword } = req.body;

      if (!email || !code || !newPassword) {
        throw new CustomError('Email, code, and new password are required', 400, 'MISSING_FIELDS');
      }

      if (newPassword.length < 8) {
        throw new CustomError('Password must be at least 8 characters long', 400, 'WEAK_PASSWORD');
      }

      throw notImplemented('Password reset');

    } catch (error) {
      this.logger.error('Reset password error', { error: error.message });
      throw error;
    }
  }

  private async getChatContacts(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Get users that the current user has chatted with
      const contacts = await this.db('messages')
        .join('users', 'messages.user_id', 'users.id')
        .join('chats', 'messages.chat_id', 'chats.id')
        .join('chat_participants', 'chats.id', 'chat_participants.chat_id')
        .where('chat_participants.user_id', userId)
        .where('messages.user_id', '!=', userId)
        .select('users.*')
        .groupBy('users.id')
        .orderBy('messages.created_at', 'desc');

      // Remove sensitive data
      const contactUsers = contacts.map((user: any) => {
        const { password_hash, two_factor_secret, ...userWithoutSensitive } = user;
        return userWithoutSensitive;
      });

      res.json(contactUsers);

    } catch (error) {
      this.logger.error('Get chat contacts error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async searchUsers(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { q, page = 1, limit = 20 } = req.query;
      const currentUserId = req.user!.userId;

      if (!q) {
        throw new CustomError('Search query is required', 400, 'MISSING_QUERY');
      }

      // Check cache first
      const cacheKey = `user_search:${q}:${page}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      // Search users
      const users = await this.db('users')
        .where(function() {
          this.where('username', 'ilike', `%${q}%`)
            .orWhere('name', 'ilike', `%${q}%`)
            .orWhere('email', 'ilike', `%${q}%`);
        })
        .where('id', '!=', currentUserId)
        .where('account_status', 'active')
        .select('*')
        .limit(parseInt(limit as string))
        .offset((parseInt(page as string) - 1) * parseInt(limit as string));

      // Remove sensitive data
      const searchResults = users.map((user: any) => {
        const { password_hash, two_factor_secret, email, ...userWithoutSensitive } = user;
        return userWithoutSensitive;
      });

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(searchResults), 300);

      res.json(searchResults);

    } catch (error) {
      this.logger.error('Search users error', { error: error.message, query: req.query.q });
      throw error;
    }
  }

  private async getUserSuggestions(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const limit = parseInt(req.query.limit as string) || 10;

      // Check cache first
      const cacheKey = `user_suggestions:${userId}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      // Get user suggestions based on mutual connections
      const suggestions = await this.db.raw(`
        SELECT u.*, COUNT(f2.follower_id) as mutual_followers
        FROM users u
        JOIN follows f1 ON u.id = f1.following_id
        JOIN follows f2 ON f1.follower_id = f2.follower_id
        WHERE f2.following_id = ? 
        AND u.id != ?
        AND u.id NOT IN (
          SELECT following_id FROM follows WHERE follower_id = ?
        )
        AND u.account_status = 'active'
        GROUP BY u.id
        ORDER BY mutual_followers DESC, u.followers_count DESC
        LIMIT ?
      `, [userId, userId, userId, limit]);

      // Remove sensitive data
      const suggestionUsers = suggestions.rows.map((user: any) => {
        const { password_hash, two_factor_secret, email, ...userWithoutSensitive } = user;
        return userWithoutSensitive;
      });

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(suggestionUsers), 600); // 10 minutes

      res.json(suggestionUsers);

    } catch (error) {
      this.logger.error('Get user suggestions error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async listFollowRequests(req: express.Request, res: express.Response): Promise<void> {
    const rows = await this.db('follow_requests')
      .join('users', 'follow_requests.requester_id', 'users.id')
      .where({ 'follow_requests.target_id': req.user!.userId, 'follow_requests.status': 'pending' })
      .select('follow_requests.id', 'users.id as userId', 'users.username', 'users.name', 'users.avatar');
    res.json(rows);
  }

  private async acceptFollowRequest(req: express.Request, res: express.Response): Promise<void> {
    const request = await this.db('follow_requests')
      .where({ id: req.params.requestId, target_id: req.user!.userId, status: 'pending' })
      .first();
    if (!request) throw new CustomError('Follow request not found', 404, 'REQUEST_NOT_FOUND');
    await this.db.transaction(async (trx) => {
      const inserted = await trx('follows')
        .insert({ follower_id: request.requester_id, following_id: request.target_id })
        .onConflict(['follower_id', 'following_id'])
        .ignore()
        .returning('id');
      await trx('follow_requests').where({ id: request.id }).update({ status: 'accepted', updated_at: new Date() });
      if (inserted.length > 0) {
        await trx('users').where({ id: request.target_id }).increment('followers_count', 1);
        await trx('users').where({ id: request.requester_id }).increment('following_count', 1);
      }
    });
    res.json({ success: true, following: true });
  }

  private async rejectFollowRequest(req: express.Request, res: express.Response): Promise<void> {
    const updated = await this.db('follow_requests')
      .where({ id: req.params.requestId, target_id: req.user!.userId, status: 'pending' })
      .update({ status: 'rejected', updated_at: new Date() });
    if (!updated) throw new CustomError('Follow request not found', 404, 'REQUEST_NOT_FOUND');
    res.json({ success: true });
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3002;
    
    this.app.listen(port, () => {
      this.logger.info(`User Service started on port ${port}`, {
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

export default UserService;
