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
  paginate
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig, Post, Comment, PaginatedResponse } from '../../../shared/types';

const uploadsRoot = path.resolve(process.cwd(), 'uploads');

function storedJson(value: unknown, fallback: unknown) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

class PostService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private upload: multer.Multer;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Post-Service');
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
        fileSize: 250 * 1024 * 1024, // 250MB
        files: 10
      },
      fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
          cb(null, true);
        } else {
          cb(new CustomError('Only image and video files are allowed', 400, 'INVALID_FILE_TYPE'));
        }
      }
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use('/uploads', express.static(uploadsRoot, {
      acceptRanges: true,
      etag: false,
      lastModified: true,
      maxAge: '7d',
      setHeaders(res, filePath) {
        if (filePath.endsWith('.mp4')) res.setHeader('Content-Type', 'video/mp4');
        else if (filePath.endsWith('.mov')) res.setHeader('Content-Type', 'video/quicktime');
        else if (filePath.endsWith('.webm')) res.setHeader('Content-Type', 'video/webm');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=604800');
      },
    }));
    this.app.use(requestLogger('Post-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Post Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Static collections must be registered before /:postId.
    this.app.get('/reels', authenticateToken, this.getReels.bind(this));
    this.app.get('/shorts', authenticateToken, this.getReels.bind(this));
    this.app.get('/stories', authenticateToken, this.getStories.bind(this));
    this.app.post('/stories/create', authenticateToken, this.upload.single('media'), this.createStory.bind(this));
    this.app.post('/stories/:storyId/view', authenticateToken, this.viewStory.bind(this));
    this.app.delete('/stories/:storyId', authenticateToken, this.deleteStory.bind(this));
    this.app.get('/products', authenticateToken, this.getProducts.bind(this));
    this.app.post('/products/create', authenticateToken, this.upload.array('images', 5), this.createProduct.bind(this));
    this.app.get('/innovations', authenticateToken, this.getInnovations.bind(this));
    this.app.post('/innovations/create', authenticateToken, this.upload.array('media', 5), this.createInnovation.bind(this));
    this.app.post('/innovations/:innovationId/like', authenticateToken, this.likeInnovation.bind(this));
    this.app.post('/innovations/:innovationId/comment', authenticateToken, this.commentOnInnovation.bind(this));

    // The mobile client reads /posts/feed and writes /posts/:id/comments.
    this.app.get('/feed', authenticateToken, this.getHomeFeed.bind(this));
    this.app.get('/trending', authenticateToken, this.getHomeFeed.bind(this));

    // Post routes
    this.app.post('/create', authenticateToken, this.upload.array('media', 10), this.createPost.bind(this));
    this.app.post('/', authenticateToken, this.upload.array('media', 10), this.createPost.bind(this));
    this.app.get('/:postId', authenticateToken, this.getPost.bind(this));
    this.app.put('/:postId', authenticateToken, this.updatePost.bind(this));
    this.app.delete('/:postId', authenticateToken, this.deletePost.bind(this));
    
    // Like/Unlike routes
    this.app.post('/:postId/like', authenticateToken, this.likePost.bind(this));
    this.app.delete('/:postId/like', authenticateToken, this.unlikePost.bind(this));
    
    // Comment routes
    this.app.post('/:postId/comment', authenticateToken, this.commentOnPost.bind(this));
    this.app.post('/:postId/comments', authenticateToken, this.commentOnPost.bind(this));
    this.app.get('/:postId/comments', authenticateToken, this.getComments.bind(this));
    this.app.post('/:postId/report', authenticateToken, this.reportPost.bind(this));
    this.app.post('/:postId/save', authenticateToken, this.savePost.bind(this));
    this.app.delete('/:postId/save', authenticateToken, this.unsavePost.bind(this));
    this.app.put('/:postId/comments/:commentId', authenticateToken, this.updateComment.bind(this));
    this.app.delete('/:postId/comments/:commentId', authenticateToken, this.deleteComment.bind(this));
  }

  private async createPost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { caption, location, category, filter, isReel, taggedUsers, hashtags } = req.body;
      const files = req.files as Express.Multer.File[];

      if (!caption && (!files || files.length === 0)) {
        throw new CustomError('Post must have caption or media', 400, 'MISSING_CONTENT');
      }

      // Process media files
      const media = [];
      if (files && files.length > 0) {
        for (const file of files) {
          const processedMedia = await this.processMedia(file);
          media.push(processedMedia);
        }
      }

      // Create post
      const [post] = await this.db('posts')
        .insert({
          user_id: userId,
          caption: caption || '',
          media: JSON.stringify(media),
          location: location || null,
          category: category || 'general',
          filter: filter || 'original',
          is_reel: isReel === 'true',
          tagged_users: taggedUsers ? JSON.stringify(JSON.parse(taggedUsers)) : null,
          hashtags: hashtags ? JSON.stringify(JSON.parse(hashtags)) : null
        })
        .returning('*');

      // Get user data for response
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const response = {
        ...post,
        media,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          avatar: user.avatar,
          isVerified: user.is_verified
        },
        stats: {
          likes: 0,
          comments: 0,
          shares: 0,
          views: 0
        },
        liked: false,
        saved: false
      };

      // Clear feed cache
      await this.clearFeedCache();

      this.logger.info('Post created', { postId: post.id, userId });
      res.json(response);

    } catch (error) {
      this.logger.error('Create post error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getPost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `post:${postId}`;
      const cachedPost = await this.redis.get(cacheKey);
      
      if (cachedPost) {
        res.json(JSON.parse(cachedPost));
        return;
      }

      // Get post with user data
      const post = await this.db('posts')
        .join('users', 'posts.user_id', 'users.id')
        .where('posts.id', postId)
        .select('posts.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
        .first();

      if (!post) {
        throw new CustomError('Post not found', 404, 'POST_NOT_FOUND');
      }

      // Check if user liked this post
      const like = await this.db('likes')
        .where({ user_id: userId, post_id: postId })
        .first();

      // Increment view count
      await this.db('posts')
        .where({ id: postId })
        .increment('views_count', 1);

      const response = {
        id: post.id,
        user: {
          id: post.user_id,
          username: post.username,
          name: post.name,
          avatar: post.avatar,
          isVerified: post.is_verified
        },
        content: {
          caption: post.caption,
          media: storedJson(post.media, []),
          time: post.created_at
        },
        stats: {
          likes: post.likes_count,
          comments: post.comments_count,
          shares: post.shares_count,
          views: post.views_count + 1
        },
        location: post.location,
        taggedUsers: storedJson(post.tagged_users, []),
        hashtags: storedJson(post.hashtags, []),
        category: post.category,
        isReel: post.is_reel,
        filter: post.filter,
        liked: !!like,
        saved: false,
        createdAt: post.created_at,
        updatedAt: post.updated_at
      };

      // Cache post
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async updatePost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;
      const { caption, location, taggedUsers, hashtags } = req.body;

      // Check if post exists and user owns it
      const post = await this.db('posts')
        .where({ id: postId, user_id: userId })
        .first();

      if (!post) {
        throw new CustomError('Post not found or not authorized', 404, 'POST_NOT_FOUND');
      }

      // Update post
      const [updatedPost] = await this.db('posts')
        .where({ id: postId })
        .update({
          caption: caption || post.caption,
          location: location || post.location,
          tagged_users: taggedUsers ? JSON.stringify(JSON.parse(taggedUsers)) : post.tagged_users,
          hashtags: hashtags ? JSON.stringify(JSON.parse(hashtags)) : post.hashtags,
          updated_at: new Date()
        })
        .returning('*');

      // Clear cache
      await this.redis.del(`post:${postId}`);

      this.logger.info('Post updated', { postId, userId });
      res.json(updatedPost);

    } catch (error) {
      this.logger.error('Update post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async deletePost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;

      // Check if post exists and user owns it
      const post = await this.db('posts')
        .where({ id: postId, user_id: userId })
        .first();

      if (!post) {
        throw new CustomError('Post not found or not authorized', 404, 'POST_NOT_FOUND');
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Delete likes
        await trx('likes').where({ post_id: postId }).del();
        
        // Delete comments
        await trx('comments').where({ post_id: postId }).del();
        
        // Delete post
        await trx('posts').where({ id: postId }).del();
      });

      // Clear cache
      await this.redis.del(`post:${postId}`);
      await this.clearFeedCache();

      this.logger.info('Post deleted', { postId, userId });
      res.json({ success: true, message: 'Post deleted successfully' });

    } catch (error) {
      this.logger.error('Delete post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async likePost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;

      // Check if already liked
      const existingLike = await this.db('likes')
        .where({ user_id: userId, post_id: postId })
        .first();

      if (existingLike) {
        res.json({ success: true, isLiked: true, likesCount: await this.getPostLikesCount(postId) });
        return;
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Create like
        await trx('likes').insert({
          user_id: userId,
          post_id: postId
        });

        // Update like count
        await trx('posts')
          .where({ id: postId })
          .increment('likes_count', 1);
      });

      // Clear cache
      await this.redis.del(`post:${postId}`);

      this.logger.info('Post liked', { postId, userId });
      res.json({ success: true, isLiked: true, likesCount: await this.getPostLikesCount(postId) });

    } catch (error) {
      this.logger.error('Like post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async unlikePost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;

      // Check if liked
      const existingLike = await this.db('likes')
        .where({ user_id: userId, post_id: postId })
        .first();

      if (!existingLike) {
        res.json({ success: true, isLiked: false, likesCount: await this.getPostLikesCount(postId) });
        return;
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Remove like
        await trx('likes')
          .where({ user_id: userId, post_id: postId })
          .del();

        // Update like count
        await trx('posts')
          .where({ id: postId })
          .decrement('likes_count', 1);
      });

      // Clear cache
      await this.redis.del(`post:${postId}`);

      this.logger.info('Post unliked', { postId, userId });
      res.json({ success: true, isLiked: false, likesCount: await this.getPostLikesCount(postId) });

    } catch (error) {
      this.logger.error('Unlike post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async commentOnPost(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const userId = req.user!.userId;
      const text = req.body.text || req.body.content;
      const { parentId } = req.body;

      if (!text) {
        throw new CustomError('Comment text is required', 400, 'MISSING_TEXT');
      }

      // Check if post exists
      const post = await this.db('posts')
        .where({ id: postId })
        .first();

      if (!post) {
        throw new CustomError('Post not found', 404, 'POST_NOT_FOUND');
      }

      // Create comment
      const [comment] = await this.db('comments')
        .insert({
          post_id: postId,
          user_id: userId,
          text,
          parent_id: parentId || null
        })
        .returning('*');

      // Update comment count
      await this.db('posts')
        .where({ id: postId })
        .increment('comments_count', 1);

      // Get user data
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const response = {
        ...comment,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          avatar: user.avatar,
          isVerified: user.is_verified
        },
        likes: [],
        replies: []
      };

      // Clear cache
      await this.redis.del(`post:${postId}`);

      this.logger.info('Comment created', { commentId: comment.id, postId, userId });
      res.json(response);

    } catch (error) {
      this.logger.error('Comment on post error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async getComments(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId } = req.params;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      // Check cache first
      const cacheKey = `comments:${postId}:${page}:${limit}`;
      const cachedComments = await this.redis.get(cacheKey);
      
      if (cachedComments) {
        res.json(JSON.parse(cachedComments));
        return;
      }

      // Get comments
      const comments = await this.db('comments')
        .join('users', 'comments.user_id', 'users.id')
        .where('comments.post_id', postId)
        .whereNull('comments.parent_id') // Only top-level comments
        .select('comments.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
        .orderBy('comments.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get replies for each comment
      for (const comment of comments) {
        const replies = await this.db('comments')
          .join('users', 'comments.user_id', 'users.id')
          .where('comments.parent_id', comment.id)
          .select('comments.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
          .orderBy('comments.created_at', 'asc')
          .limit(5);

        comment.replies = replies.map((reply: any) => ({
          ...reply,
          user: {
            id: reply.user_id,
            username: reply.username,
            name: reply.name,
            avatar: reply.avatar,
            isVerified: reply.is_verified
          }
        }));
      }

      // Get total count
      const totalCount = await this.db('comments')
        .where('post_id', postId)
        .whereNull('parent_id')
        .count('* as count')
        .first();

      const total = parseInt(totalCount.count as string);

      const response: PaginatedResponse<Comment> = {
        data: comments.map((comment: any) => ({
          id: comment.id,
          postId: comment.post_id,
          userId: comment.user_id,
          user: {
            id: comment.user_id,
            username: comment.username,
            name: comment.name,
            avatar: comment.avatar,
            isVerified: comment.is_verified
          },
          text: comment.text,
          createdAt: comment.created_at,
          updatedAt: comment.updated_at,
          likes: [],
          replies: comment.replies || []
        })),
        pagination: paginate(page, limit, total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get comments error', { error: error.message, postId: req.params.postId });
      throw error;
    }
  }

  private async updateComment(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId, commentId } = req.params;
      const userId = req.user!.userId;
      const { text } = req.body;

      if (!text) {
        throw new CustomError('Comment text is required', 400, 'MISSING_TEXT');
      }

      // Check if comment exists and user owns it
      const comment = await this.db('comments')
        .where({ id: commentId, user_id: userId, post_id: postId })
        .first();

      if (!comment) {
        throw new CustomError('Comment not found or not authorized', 404, 'COMMENT_NOT_FOUND');
      }

      // Update comment
      const [updatedComment] = await this.db('comments')
        .where({ id: commentId })
        .update({
          text,
          updated_at: new Date()
        })
        .returning('*');

      // Clear cache
      await this.redis.del(`comments:${postId}:*`);

      this.logger.info('Comment updated', { commentId, postId, userId });
      res.json(updatedComment);

    } catch (error) {
      this.logger.error('Update comment error', { error: error.message, commentId: req.params.commentId });
      throw error;
    }
  }

  private async deleteComment(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { postId, commentId } = req.params;
      const userId = req.user!.userId;

      // Check if comment exists and user owns it
      const comment = await this.db('comments')
        .where({ id: commentId, user_id: userId, post_id: postId })
        .first();

      if (!comment) {
        throw new CustomError('Comment not found or not authorized', 404, 'COMMENT_NOT_FOUND');
      }

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Delete comment and replies
        await trx('comments').where({ id: commentId }).orWhere({ parent_id: commentId }).del();
        
        // Update comment count
        await trx('posts')
          .where({ id: postId })
          .decrement('comments_count', 1);
      });

      // Clear cache
      await this.redis.del(`comments:${postId}:*`);

      this.logger.info('Comment deleted', { commentId, postId, userId });
      res.json({ success: true, message: 'Comment deleted successfully' });

    } catch (error) {
      this.logger.error('Delete comment error', { error: error.message, commentId: req.params.commentId });
      throw error;
    }
  }

  private async getReels(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { page = 1, limit = 20, category = 'all' } = req.query;
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `reels:${category}:${page}:${limit}`;
      const cachedReels = await this.redis.get(cacheKey);
      
      if (cachedReels) {
        res.json(JSON.parse(cachedReels));
        return;
      }

      // Build query
      let query = this.db('posts')
        .join('users', 'posts.user_id', 'users.id')
        .where('posts.is_reel', true)
        .select('posts.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');

      if (category !== 'all') {
        query = query.where('posts.category', category);
      }

      const reels = await query
        .orderBy('posts.created_at', 'desc')
        .limit(parseInt(limit as string))
        .offset((parseInt(page as string) - 1) * parseInt(limit as string));

      // Get total count
      let countQuery = this.db('posts').where('is_reel', true);
      if (category !== 'all') {
        countQuery = countQuery.where('category', category);
      }
      const totalCount = await countQuery.count('* as count').first();
      const total = parseInt(totalCount.count as string);

      const response: PaginatedResponse<any> = {
        data: reels.map((reel: any) => ({
          id: reel.id,
          user: {
            name: reel.name,
            avatar: reel.avatar,
            verified: reel.is_verified
          },
          video: (storedJson(reel.media, []) as Array<{ url?: string }>)[0]?.url || '',
          caption: reel.caption,
          likes: reel.likes_count,
          comments: reel.comments_count,
          shares: reel.shares_count,
          category: reel.category,
          music: '', // TODO: Add music support
          createdAt: reel.created_at
        })),
        pagination: paginate(parseInt(page as string), parseInt(limit as string), total)
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get reels error', { error: error.message });
      throw error;
    }
  }

  private async getStories(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `stories:${userId}`;
      const cachedStories = await this.redis.get(cacheKey);
      
      if (cachedStories) {
        res.json(JSON.parse(cachedStories));
        return;
      }

      // Get stories from followed users
      const stories = await this.db('stories')
        .join('users', 'stories.user_id', 'users.id')
        .where('stories.expires_at', '>', new Date())
        .where(function (this: any) {
          this.where('stories.user_id', userId).orWhereIn('stories.user_id', function (this: any) {
            this.select('following_id').from('follows').where('follower_id', userId);
          });
        })
        .select('stories.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
        .orderBy('stories.created_at', 'desc');

      const response = stories.map((story: any) => ({
        id: story.id,
        user: {
          id: story.user_id,
          username: story.username,
          name: story.name,
          avatar: story.avatar,
          isVerified: story.is_verified
        },
        media: storedJson(story.media, null),
        caption: story.caption,
        viewers: [], // TODO: Get actual viewers
        expiresAt: story.expires_at,
        createdAt: story.created_at
      }));

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 60); // 1 minute

      res.json(response);

    } catch (error) {
      this.logger.error('Get stories error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async createStory(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { caption } = req.body;
      const file = req.file;

      if (!file) {
        throw new CustomError('Media file is required', 400, 'MISSING_FILE');
      }

      // Process media
      const processedMedia = await this.processMedia(file);

      // Create story
      const [story] = await this.db('stories')
        .insert({
          user_id: userId,
          media: JSON.stringify(processedMedia),
          caption: caption || '',
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000) // 24 hours
        })
        .returning('*');

      // Get user data
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const response = {
        ...story,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          avatar: user.avatar,
          isVerified: user.is_verified
        },
        media: processedMedia,
        viewers: [],
        expiresAt: story.expires_at,
        createdAt: story.created_at
      };

      // Clear stories cache
      await this.clearStoriesCache();

      this.logger.info('Story created', { storyId: story.id, userId });
      res.json(response);

    } catch (error) {
      this.logger.error('Create story error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async viewStory(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { storyId } = req.params;
      const userId = req.user!.userId;

      // Check if story exists
      const story = await this.db('stories')
        .where({ id: storyId })
        .first();

      if (!story) {
        throw new CustomError('Story not found', 404, 'STORY_NOT_FOUND');
      }

      // Check if already viewed
      const existingView = await this.db('story_views')
        .where({ story_id: storyId, user_id: userId })
        .first();

      if (!existingView) {
        // Record view
        await this.db('story_views').insert({
          story_id: storyId,
          user_id: userId
        });
      }

      // Clear stories cache
      await this.clearStoriesCache();

      this.logger.info('Story viewed', { storyId, userId });
      res.json({ success: true, message: 'Story viewed' });

    } catch (error) {
      this.logger.error('View story error', { error: error.message, storyId: req.params.storyId });
      throw error;
    }
  }

  private async deleteStory(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { storyId } = req.params;
      const userId = req.user!.userId;

      const story = await this.db('stories').where({ id: storyId }).first();
      if (!story) {
        throw new CustomError('Story not found', 404, 'STORY_NOT_FOUND');
      }

      if (story.user_id !== userId) {
        throw new CustomError('Not authorized to delete this story', 403, 'FORBIDDEN');
      }

      await this.db('stories').where({ id: storyId, user_id: userId }).del();
      await this.clearStoriesCache();

      this.logger.info('Story deleted', { storyId, userId });
      res.json({ success: true, message: 'Story deleted' });
    } catch (error) {
      this.logger.error('Delete story error', { error: error.message, storyId: req.params.storyId });
      throw error;
    }
  }

  private async getProducts(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { page = 1, limit = 20, category, location } = req.query;

      // Build query
      let query = this.db('products')
        .join('users', 'products.seller_id', 'users.id')
        .where('products.is_available', true)
        .select('products.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');

      if (category) {
        query = query.where('products.category', category);
      }

      if (location) {
        query = query.where('products.location', 'ilike', `%${location}%`);
      }

      const products = await query
        .orderBy('products.created_at', 'desc')
        .limit(parseInt(limit as string))
        .offset((parseInt(page as string) - 1) * parseInt(limit as string));

      const response = products.map((product: any) => ({
        id: product.id,
        seller: {
          id: product.seller_id,
          username: product.username,
          name: product.name,
          avatar: product.avatar,
          isVerified: product.is_verified
        },
        name: product.name,
        description: product.description,
        price: product.price,
        images: JSON.parse(product.images || '[]'),
        category: product.category,
        location: product.location,
        condition: product.condition,
        tags: JSON.parse(product.tags || '[]'),
        isAvailable: product.is_available,
        createdAt: product.created_at
      }));

      res.json(response);

    } catch (error) {
      this.logger.error('Get products error', { error: error.message });
      throw error;
    }
  }

  private async createProduct(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { name, description, price, category, location, condition, tags } = req.body;
      const files = req.files as Express.Multer.File[];

      if (!name || !description || !price || !category) {
        throw new CustomError('Name, description, price, and category are required', 400, 'MISSING_FIELDS');
      }

      // Process images
      const images = [];
      if (files && files.length > 0) {
        for (const file of files) {
          const processedImage = await this.processMedia(file);
          images.push(processedImage.url);
        }
      }

      // Create product
      const [product] = await this.db('products')
        .insert({
          seller_id: userId,
          name,
          description,
          price: parseFloat(price),
          images: JSON.stringify(images),
          category,
          location: location || null,
          condition: condition || 'good',
          tags: tags ? JSON.stringify(JSON.parse(tags)) : null
        })
        .returning('*');

      // Get seller data
      const seller = await this.db('users')
        .where({ id: userId })
        .first();

      const response = {
        ...product,
        seller: {
          id: seller.id,
          username: seller.username,
          name: seller.name,
          avatar: seller.avatar,
          isVerified: seller.is_verified
        },
        images: JSON.parse(product.images || '[]'),
        tags: JSON.parse(product.tags || '[]')
      };

      this.logger.info('Product created', { productId: product.id, userId });
      res.json(response);

    } catch (error) {
      this.logger.error('Create product error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getInnovations(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { page = 1, limit = 20 } = req.query;

      // Get innovations (using posts with innovation category)
      const innovations = await this.db('posts')
        .join('users', 'posts.user_id', 'users.id')
        .where('posts.category', 'innovation')
        .select('posts.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified')
        .orderBy('posts.created_at', 'desc')
        .limit(parseInt(limit as string))
        .offset((parseInt(page as string) - 1) * parseInt(limit as string));

      const response = innovations.map((innovation: any) => ({
        id: innovation.id,
        user: {
          id: innovation.user_id,
          username: innovation.username,
          name: innovation.name,
          avatar: innovation.avatar,
          isVerified: innovation.is_verified
        },
        content: {
          caption: innovation.caption,
          media: JSON.parse(innovation.media || '[]'),
          time: innovation.created_at
        },
        stats: {
          likes: innovation.likes_count,
          comments: innovation.comments_count,
          shares: innovation.shares_count,
          views: innovation.views_count
        },
        createdAt: innovation.created_at
      }));

      res.json(response);

    } catch (error) {
      this.logger.error('Get innovations error', { error: error.message });
      throw error;
    }
  }

  private async createInnovation(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { caption, taggedUsers, hashtags } = req.body;
      const files = req.files as Express.Multer.File[];

      if (!caption && (!files || files.length === 0)) {
        throw new CustomError('Innovation must have caption or media', 400, 'MISSING_CONTENT');
      }

      // Process media files
      const media = [];
      if (files && files.length > 0) {
        for (const file of files) {
          const processedMedia = await this.processMedia(file);
          media.push(processedMedia);
        }
      }

      // Create innovation post
      const [innovation] = await this.db('posts')
        .insert({
          user_id: userId,
          caption: caption || '',
          media: JSON.stringify(media),
          category: 'innovation',
          tagged_users: taggedUsers ? JSON.stringify(JSON.parse(taggedUsers)) : null,
          hashtags: hashtags ? JSON.stringify(JSON.parse(hashtags)) : null
        })
        .returning('*');

      // Get user data
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const response = {
        ...innovation,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          avatar: user.avatar,
          isVerified: user.is_verified
        },
        content: {
          caption: innovation.caption,
          media: JSON.parse(innovation.media || '[]'),
          time: innovation.created_at
        },
        stats: {
          likes: 0,
          comments: 0,
          shares: 0,
          views: 0
        },
        createdAt: innovation.created_at
      };

      this.logger.info('Innovation created', { innovationId: innovation.id, userId });
      res.json(response);

    } catch (error) {
      this.logger.error('Create innovation error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async likeInnovation(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { innovationId } = req.params;
      const userId = req.user!.userId;

      // Use the same logic as likePost
      await this.likePost({ params: { postId: innovationId }, user: { userId } } as any, res);

    } catch (error) {
      this.logger.error('Like innovation error', { error: error.message, innovationId: req.params.innovationId });
      throw error;
    }
  }

  private async commentOnInnovation(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { innovationId } = req.params;
      const userId = req.user!.userId;

      // Use the same logic as commentOnPost
      await this.commentOnPost({ params: { postId: innovationId }, user: { userId }, body: req.body } as any, res);

    } catch (error) {
      this.logger.error('Comment on innovation error', { error: error.message, innovationId: req.params.innovationId });
      throw error;
    }
  }

  // Helper methods
  private async processMedia(file: Express.Multer.File): Promise<any> {
    const subtype = (file.mimetype.split('/')[1] || 'bin').split(';')[0];
    const extension = subtype === 'quicktime' ? 'mov' : subtype;
    const filename = `${uuidv4()}_${Date.now()}.${extension}`;
    const postsDir = path.join(uploadsRoot, 'posts');
    fs.mkdirSync(postsDir, { recursive: true });
    
    if (file.mimetype.startsWith('image/')) {
      let sharp: typeof import('sharp') | null = null;
      try {
        sharp = (await import('sharp')).default;
      } catch {
        sharp = null;
      }

      if (sharp) {
        const imageName = `${uuidv4()}_${Date.now()}.jpg`;
        const processedImage = await sharp(file.buffer)
          .resize(1080, 1080, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 90 })
          .toBuffer();

        fs.writeFileSync(path.join(postsDir, imageName), processedImage);
        const url = `/uploads/posts/${imageName}`;

        return {
          id: uuidv4(),
          type: 'image',
          url,
          size: processedImage.length,
          width: 1080,
          height: 1080
        };
      }

      // Fallback when sharp native binary is unavailable: store original image buffer
      fs.writeFileSync(path.join(postsDir, filename), file.buffer);
      return {
        id: uuidv4(),
        type: 'image',
        url: `/uploads/posts/${filename}`,
        size: file.buffer.length,
        width: 1080,
        height: 1080
      };
    } else if (file.mimetype.startsWith('video/')) {
      fs.writeFileSync(path.join(postsDir, filename), file.buffer);
      const url = `/uploads/posts/${filename}`;
      
      return {
        id: uuidv4(),
        type: 'video',
        url,
        thumbnail: `/uploads/thumbnails/${filename.replace(/\.[^/.]+$/, '.jpg')}`,
        size: file.size,
        duration: 0
      };
    }

    throw new CustomError('Unsupported media type', 400, 'UNSUPPORTED_MEDIA_TYPE');
  }

  private async getHomeFeed(req: express.Request, res: express.Response): Promise<void> {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const userId = req.user!.userId;
    const trending = req.path.endsWith('/trending');
    const rows = await this.db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .where('users.account_status', 'active')
      .orderBy(trending ? 'posts.likes_count' : 'posts.created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select('posts.*', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');
    const ids = rows.map((row: { id: string }) => row.id);
    const likes = ids.length
      ? await this.db('likes').where({ user_id: userId }).whereIn('post_id', ids).select('post_id')
      : [];
    let saved: { post_id: string }[] = [];
    if (ids.length) {
      try {
        saved = await this.db('saved_posts').where({ user_id: userId }).whereIn('post_id', ids).select('post_id');
      } catch (error: any) {
        if (error?.code !== '42P01') throw error;
      }
    }
    const likedIds = new Set(likes.map((row: { post_id: string }) => row.post_id));
    const savedIds = new Set(saved.map((row: { post_id: string }) => row.post_id));
    res.json(rows.map((post: any) => ({
      id: post.id,
      user_id: post.user_id,
      caption: post.caption,
      media: typeof post.media === 'string' ? JSON.parse(post.media) : post.media,
      location: post.location,
      is_reel: post.is_reel,
      hashtags: typeof post.hashtags === 'string' ? JSON.parse(post.hashtags) : post.hashtags,
      created_at: post.created_at,
      likesCount: post.likes_count || 0,
      commentsCount: post.comments_count || 0,
      liked: likedIds.has(post.id),
      saved: savedIds.has(post.id),
      comments: [],
      user: {
        id: post.user_id,
        username: post.username,
        name: post.name,
        avatar: post.avatar,
        isVerified: post.is_verified,
      },
    })));
  }

  private async reportPost(req: express.Request, res: express.Response): Promise<void> {
    const { postId } = req.params;
    const userId = req.user!.userId;
    const post = await this.db('posts').where({ id: postId }).first();
    if (!post) throw new CustomError('Post not found', 404, 'POST_NOT_FOUND');
    const reason = String(req.body?.reason || 'other').slice(0, 80);
    await this.db('reports').insert({
      reporter_id: userId,
      target_type: 'post',
      target_id: postId,
      reported_user_id: post.user_id,
      reason: ['spam', 'harassment', 'hate', 'nudity', 'violence', 'scam', 'self_harm', 'other'].includes(reason) ? reason : 'other',
    });
    res.json({ success: true, status: 'open' });
  }

  private async savePost(req: express.Request, res: express.Response): Promise<void> {
    const { postId } = req.params;
    const userId = req.user!.userId;
    const post = await this.db('posts').where({ id: postId }).first();
    if (!post) throw new CustomError('Post not found', 404, 'POST_NOT_FOUND');
    await this.db('saved_posts').insert({ user_id: userId, post_id: postId }).onConflict(['user_id', 'post_id']).ignore();
    res.json({ success: true, saved: true });
  }

  private async unsavePost(req: express.Request, res: express.Response): Promise<void> {
    await this.db('saved_posts').where({ user_id: req.user!.userId, post_id: req.params.postId }).del();
    res.json({ success: true, saved: false });
  }

  private async getPostLikesCount(postId: string): Promise<number> {
    const result = await this.db('posts')
      .where({ id: postId })
      .select('likes_count')
      .first();
    
    return result?.likes_count || 0;
  }

  private async clearFeedCache(): Promise<void> {
    // Clear all feed-related cache keys
    const keys = await this.redis.getClient().keys('feed:*');
    if (keys.length > 0) {
      await this.redis.getClient().del(...keys);
    }
  }

  private async clearStoriesCache(): Promise<void> {
    // Clear all stories-related cache keys
    const keys = await this.redis.getClient().keys('stories:*');
    if (keys.length > 0) {
      await this.redis.getClient().del(...keys);
    }
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3003;
    
    this.app.listen(port, () => {
      this.logger.info(`Post Service started on port ${port}`, {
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

export default PostService;
