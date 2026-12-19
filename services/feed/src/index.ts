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
import { ServiceConfig, Post, PaginatedResponse, User } from '../../../shared/types';

class FeedService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Feed-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Feed-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (_req, res) => {
      res.json({
        service: 'Feed Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Feed routes
    this.app.get('/feed', authenticateToken, this.getFeed.bind(this));
    this.app.get('/explore', authenticateToken, this.getExploreFeed.bind(this));
    this.app.get('/trending', authenticateToken, this.getTrendingFeed.bind(this));
    this.app.get('/nearby', authenticateToken, this.getNearbyFeed.bind(this));
    
    // Feed preferences
    this.app.get('/preferences', authenticateToken, this.getFeedPreferences.bind(this));
    this.app.put('/preferences', authenticateToken, this.updateFeedPreferences.bind(this));
    
    // Feed analytics
    this.app.get('/analytics', authenticateToken, this.getFeedAnalytics.bind(this));
  }

  private queryValue(req: express.Request, key: string, fallback: string): string {
    const value = req.query[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
    if (Array.isArray(value)) {
      const first = value[0];
      if (typeof first === 'string' && first.length > 0) {
        return first;
      }
    }
    return fallback;
  }

  private getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown error';
  }

  private async getFeed(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(this.queryValue(req, 'page', '1'), 10) || 1;
      const limit = parseInt(this.queryValue(req, 'limit', '10'), 10) || 10;

      // Check cache first
      const cacheKey = `feed:${userId}:${page}:${limit}`;
      const cachedFeed = await this.redis.get(cacheKey);
      
      if (cachedFeed) {
        res.json(JSON.parse(cachedFeed));
        return;
      }

      // Get personalized feed
      const feed = await this.generatePersonalizedFeed(userId, page, limit);

      // Cache feed for 5 minutes
      await this.redis.set(cacheKey, JSON.stringify(feed), 300);

      res.json(feed);

    } catch (error) {
      this.logger.error('Get feed error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  private async getExploreFeed(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(this.queryValue(req, 'page', '1'), 10) || 1;
      const limit = parseInt(this.queryValue(req, 'limit', '20'), 10) || 20;
      const category = this.queryValue(req, 'category', 'all');

      // Check cache first
      const cacheKey = `explore:${category}:${page}:${limit}`;
      const cachedExplore = await this.redis.get(cacheKey);
      
      if (cachedExplore) {
        res.json(JSON.parse(cachedExplore));
        return;
      }

      // Get explore feed (posts from users not followed)
      const exploreFeed = await this.generateExploreFeed(userId, page, limit, category);

      // Cache explore feed for 10 minutes
      await this.redis.set(cacheKey, JSON.stringify(exploreFeed), 600);

      res.json(exploreFeed);

    } catch (error) {
      this.logger.error('Get explore feed error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  private async getTrendingFeed(req: express.Request, res: express.Response): Promise<void> {
    try {
      const page = parseInt(this.queryValue(req, 'page', '1'), 10) || 1;
      const limit = parseInt(this.queryValue(req, 'limit', '20'), 10) || 20;
      const timeframe = this.queryValue(req, 'timeframe', '24h');

      // Check cache first
      const cacheKey = `trending:${timeframe}:${page}:${limit}`;
      const cachedTrending = await this.redis.get(cacheKey);
      
      if (cachedTrending) {
        res.json(JSON.parse(cachedTrending));
        return;
      }

      // Get trending posts
      const trendingFeed = await this.generateTrendingFeed(page, limit, timeframe);

      // Cache trending feed for 30 minutes
      await this.redis.set(cacheKey, JSON.stringify(trendingFeed), 1800);

      res.json(trendingFeed);

    } catch (error) {
      this.logger.error('Get trending feed error', { error: this.getErrorMessage(error) });
      throw error;
    }
  }

  private async getNearbyFeed(req: express.Request, res: express.Response): Promise<void> {
    try {
      const lat = this.queryValue(req, 'lat', '');
      const lng = this.queryValue(req, 'lng', '');
      const radius = this.queryValue(req, 'radius', '10');
      const page = parseInt(this.queryValue(req, 'page', '1'), 10) || 1;
      const limit = parseInt(this.queryValue(req, 'limit', '20'), 10) || 20;

      if (!lat || !lng) {
        throw new CustomError('Latitude and longitude are required', 400, 'MISSING_COORDINATES');
      }

      // Check cache first
      const cacheKey = `nearby:${lat}:${lng}:${radius}:${page}:${limit}`;
      const cachedNearby = await this.redis.get(cacheKey);
      
      if (cachedNearby) {
        res.json(JSON.parse(cachedNearby));
        return;
      }

      // Get nearby posts
      const nearbyFeed = await this.generateNearbyFeed(
        parseFloat(lat),
        parseFloat(lng),
        parseFloat(radius), 
        page, 
        limit
      );

      // Cache nearby feed for 5 minutes
      await this.redis.set(cacheKey, JSON.stringify(nearbyFeed), 300);

      res.json(nearbyFeed);

    } catch (error) {
      this.logger.error('Get nearby feed error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  private async getFeedPreferences(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Get user's feed preferences
      const preferences = await this.db('feed_preferences')
        .where({ user_id: userId })
        .first();

      const defaultPreferences = {
        algorithm: 'personalized',
        categories: ['general', 'technology', 'lifestyle', 'entertainment'],
        languages: ['en'],
        contentTypes: ['posts', 'reels', 'stories'],
        hideReposts: false,
        hideAds: false,
        showNSFW: false
      };

      res.json(preferences || defaultPreferences);

    } catch (error) {
      this.logger.error('Get feed preferences error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  private async updateFeedPreferences(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const preferences = req.body;

      // Update or create feed preferences
      await this.db('feed_preferences')
        .insert({
          user_id: userId,
          ...preferences,
          updated_at: new Date()
        })
        .onConflict('user_id')
        .merge();

      // Clear user's feed cache
      await this.clearUserFeedCache(userId);

      this.logger.info('Feed preferences updated', { userId, preferences });
      res.json({ success: true, message: 'Feed preferences updated successfully' });

    } catch (error) {
      this.logger.error('Update feed preferences error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  private async getFeedAnalytics(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const timeframe = this.queryValue(req, 'timeframe', '7d');

      // Get feed analytics
      const analytics = await this.generateFeedAnalytics(userId, timeframe);

      res.json(analytics);

    } catch (error) {
      this.logger.error('Get feed analytics error', { error: this.getErrorMessage(error), userId: req.user?.userId });
      throw error;
    }
  }

  // Algorithmic feed generation methods
  private async generatePersonalizedFeed(userId: string, page: number, limit: number): Promise<PaginatedResponse<Post>> {
    // Get user's following list
    const following = await this.db('follows')
      .where('follower_id', userId)
      .select('following_id');

    const followingIds = following.map((f: any) => f.following_id);

    if (followingIds.length === 0) {
      // If user follows no one, return trending posts
      return this.generateTrendingFeed(page, limit, '24h');
    }

    // Build feed query with scoring algorithm
    const feedQuery = this.db.raw(`
      SELECT p.*, u.username, u.name, u.avatar, u.is_verified,
      (
        -- Recency score (newer posts get higher score)
        EXTRACT(EPOCH FROM (NOW() - p.created_at)) / 3600 * -0.1 +
        
        -- Engagement score (likes, comments, shares)
        (p.likes_count * 1.0 + p.comments_count * 2.0 + p.shares_count * 3.0) * 0.3 +
        
        -- User relationship score (closer connections get higher score)
        CASE 
          WHEN p.user_id = ? THEN 100
          WHEN p.user_id IN (${followingIds.map(() => '?').join(',')}) THEN 50
          ELSE 10
        END * 0.4 +
        
        -- Content type preference score
        CASE p.category
          WHEN 'technology' THEN 20
          WHEN 'lifestyle' THEN 15
          WHEN 'entertainment' THEN 10
          ELSE 5
        END * 0.2
      ) as score
      FROM posts p
      JOIN users u ON p.user_id = u.id
      WHERE p.user_id IN (${followingIds.map(() => '?').join(',')})
      AND u.account_status = 'active'
      ORDER BY score DESC, p.created_at DESC
      LIMIT ? OFFSET ?
    `, [userId, ...followingIds, ...followingIds, limit, (page - 1) * limit]);

    const posts = await feedQuery;

    // Get total count
    const totalCount = await this.db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .whereIn('posts.user_id', followingIds)
      .where('users.account_status', 'active')
      .count('* as count')
      .first();

    const total = parseInt(totalCount.count as string);

    // Format posts
    const formattedPosts = posts.rows.map((post: any) => this.formatPost(post));

    return {
      data: formattedPosts,
      pagination: paginate(page, limit, total)
    };
  }

  private async generateExploreFeed(userId: string, page: number, limit: number, category: string): Promise<PaginatedResponse<Post>> {
    // Get users that the current user doesn't follow
    const following = await this.db('follows')
      .where('follower_id', userId)
      .select('following_id');

    const followingIds = following.map((f: any) => f.following_id);

    // Build explore query
    let query = this.db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('users.account_status', 'active')
      .where('posts.user_id', '!=', userId);

    if (followingIds.length > 0) {
      query = query.whereNotIn('posts.user_id', followingIds);
    }

    if (category !== 'all') {
      query = query.where('posts.category', category);
    }

    const posts = await query
      .select('posts.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
      .orderBy('posts.likes_count', 'desc')
      .orderBy('posts.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    // Get total count
    let countQuery = this.db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('users.account_status', 'active')
      .where('posts.user_id', '!=', userId);

    if (followingIds.length > 0) {
      countQuery = countQuery.whereNotIn('posts.user_id', followingIds);
    }

    if (category !== 'all') {
      countQuery = countQuery.where('posts.category', category);
    }

    const totalCount = await countQuery.count('* as count').first();
    const total = parseInt(totalCount.count as string);

    // Format posts
    const formattedPosts = posts.map((post: any) => this.formatPost(post));

    return {
      data: formattedPosts,
      pagination: paginate(page, limit, total)
    };
  }

  private async generateTrendingFeed(page: number, limit: number, timeframe: string): Promise<PaginatedResponse<Post>> {
    // Calculate time threshold based on timeframe
    let timeThreshold: Date;
    switch (timeframe) {
      case '1h':
        timeThreshold = new Date(Date.now() - 60 * 60 * 1000);
        break;
      case '24h':
        timeThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000);
        break;
      case '7d':
        timeThreshold = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        break;
      case '30d':
        timeThreshold = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        break;
      default:
        timeThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000);
    }

    // Get trending posts using engagement velocity
    const posts = await this.db.raw(`
      SELECT p.*, u.username, u.name, u.avatar, u.is_verified,
      (
        -- Engagement velocity (engagement per hour)
        (p.likes_count + p.comments_count * 2 + p.shares_count * 3) / 
        GREATEST(EXTRACT(EPOCH FROM (NOW() - p.created_at)) / 3600, 1)
      ) as trending_score
      FROM posts p
      JOIN users u ON p.user_id = u.id
      WHERE p.created_at > ?
      AND u.account_status = 'active'
      ORDER BY trending_score DESC, p.created_at DESC
      LIMIT ? OFFSET ?
    `, [timeThreshold, limit, (page - 1) * limit]);

    // Get total count
    const totalCount = await this.db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('posts.created_at', '>', timeThreshold)
      .where('users.account_status', 'active')
      .count('* as count')
      .first();

    const total = parseInt(totalCount.count as string);

    // Format posts
    const formattedPosts = posts.rows.map((post: any) => this.formatPost(post));

    return {
      data: formattedPosts,
      pagination: paginate(page, limit, total)
    };
  }

  private async generateNearbyFeed(lat: number, lng: number, radius: number, page: number, limit: number): Promise<PaginatedResponse<Post>> {
    // Get nearby posts using Haversine formula
    const posts = await this.db.raw(`
      SELECT p.*, u.username, u.name, u.avatar, u.is_verified,
      (
        6371 * acos(
          cos(radians(?)) * cos(radians(p.latitude)) * 
          cos(radians(p.longitude) - radians(?)) + 
          sin(radians(?)) * sin(radians(p.latitude))
        )
      ) as distance
      FROM posts p
      JOIN users u ON p.user_id = u.id
      WHERE p.latitude IS NOT NULL 
      AND p.longitude IS NOT NULL
      AND u.account_status = 'active'
      HAVING distance <= ?
      ORDER BY distance ASC, p.created_at DESC
      LIMIT ? OFFSET ?
    `, [lat, lng, lat, radius, limit, (page - 1) * limit]);

    // Get total count
    const totalCount = await this.db.raw(`
      SELECT COUNT(*) as count
      FROM posts p
      JOIN users u ON p.user_id = u.id
      WHERE p.latitude IS NOT NULL 
      AND p.longitude IS NOT NULL
      AND u.account_status = 'active'
      AND (
        6371 * acos(
          cos(radians(?)) * cos(radians(p.latitude)) * 
          cos(radians(p.longitude) - radians(?)) + 
          sin(radians(?)) * sin(radians(p.latitude))
        )
      ) <= ?
    `, [lat, lng, lat, radius]);

    const total = parseInt(totalCount.rows[0].count as string);

    // Format posts
    const formattedPosts = posts.rows.map((post: any) => ({
      ...this.formatPost(post),
      distance: post.distance
    }));

    return {
      data: formattedPosts,
      pagination: paginate(page, limit, total)
    };
  }

  private async generateFeedAnalytics(userId: string, timeframe: string): Promise<any> {
    // Calculate time threshold
    let timeThreshold: Date;
    switch (timeframe) {
      case '1h':
        timeThreshold = new Date(Date.now() - 60 * 60 * 1000);
        break;
      case '24h':
        timeThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000);
        break;
      case '7d':
        timeThreshold = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        break;
      case '30d':
        timeThreshold = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        break;
      default:
        timeThreshold = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    }

    // Get feed analytics
    const analytics = await this.db.raw(`
      SELECT 
        COUNT(DISTINCT p.id) as posts_viewed,
        COUNT(DISTINCT l.id) as posts_liked,
        COUNT(DISTINCT c.id) as posts_commented,
        AVG(p.likes_count) as avg_likes,
        AVG(p.comments_count) as avg_comments,
        AVG(p.shares_count) as avg_shares,
        COUNT(DISTINCT p.category) as categories_engaged,
        COUNT(DISTINCT p.user_id) as creators_engaged
      FROM posts p
      LEFT JOIN likes l ON p.id = l.post_id AND l.user_id = ?
      LEFT JOIN comments c ON p.id = c.post_id AND c.user_id = ?
      WHERE p.created_at > ?
      AND p.user_id IN (
        SELECT following_id FROM follows WHERE follower_id = ?
      )
    `, [userId, userId, timeThreshold, userId]);

    return analytics.rows[0];
  }

  private formatAuthor(post: any): User {
    const user: User = {
      id: String(post.user_id ?? ''),
      username: String(post.username ?? ''),
      email: String(post.email ?? ''),
      name: String(post.name ?? ''),
      followers: Number(post.followers_count ?? post.followers ?? 0),
      following: Number(post.following_count ?? post.following ?? 0),
      isVerified: Boolean(post.is_verified),
      createdAt: String(post.user_created_at ?? post.created_at ?? ''),
      updatedAt: String(post.user_updated_at ?? post.updated_at ?? ''),
    };

    if (post.avatar) {
      user.avatar = String(post.avatar);
    }

    return user;
  }

  private formatPost(post: any): Post {
    const formatted: Post = {
      id: post.id,
      userId: post.user_id,
      user: this.formatAuthor(post),
      content: {
        caption: post.caption,
        media: JSON.parse(post.media || '[]'),
        time: post.created_at
      },
      stats: {
        likes: post.likes_count,
        comments: post.comments_count,
        shares: post.shares_count,
        views: post.views_count
      },
      liked: false,
      saved: false,
      createdAt: post.created_at,
      updatedAt: post.updated_at
    };

    if (post.latitude && post.longitude) {
      formatted.coordinates = {
        latitude: post.latitude,
        longitude: post.longitude
      };
    }
    if (post.location) {
      formatted.location = post.location;
    }
    if (post.tagged_users) {
      formatted.taggedUsers = JSON.parse(post.tagged_users);
    }
    if (post.hashtags) {
      formatted.hashtags = JSON.parse(post.hashtags);
    }
    if (post.category) {
      formatted.category = post.category;
    }
    if (typeof post.is_reel === 'boolean') {
      formatted.isReel = post.is_reel;
    }
    if (post.filter) {
      formatted.filter = post.filter;
    }

    return formatted;
  }

  private async clearUserFeedCache(userId: string): Promise<void> {
    const keys = await this.redis.getClient().keys(`feed:${userId}:*`);
    if (keys.length > 0) {
      await this.redis.getClient().del(...keys);
    }
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3004;
    
    this.app.listen(port, () => {
      this.logger.info(`Feed Service started on port ${port}`, {
        environment: this.config.environment,
        version: process.env['npm_package_version'] || '1.0.0'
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

export default FeedService;
