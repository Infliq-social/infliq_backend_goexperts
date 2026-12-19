import express from 'express';
import ffmpeg from 'fluent-ffmpeg';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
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

interface VideoQualityProfile {
  id: string;
  name: string;
  resolution: string;
  bitrate: string;
  fps: number;
  codec: string;
  preset: string;
  crf: number;
  maxFileSize: number;
  targetAudience: 'mobile' | 'desktop' | 'premium' | 'data_saver';
}

interface UserVideoPreferences {
  userId: string;
  preferredQuality: string;
  dataSaverMode: boolean;
  autoQuality: boolean;
  maxResolution: string;
  bandwidthLimit: number; // Mbps
  deviceType: 'mobile' | 'tablet' | 'desktop';
  networkType: 'wifi' | 'cellular' | 'unknown';
  lastUpdated: Date;
}

interface VideoProcessingJob {
  id: string;
  userId: string;
  originalVideoId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  qualityProfiles: string[];
  progress: number;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  processedVideos: ProcessedVideo[];
}

interface ProcessedVideo {
  qualityProfile: string;
  fileUrl: string;
  fileSize: number;
  duration: number;
  resolution: string;
  bitrate: number;
  thumbnailUrl: string;
}

interface VideoAnalytics {
  userId: string;
  videoId: string;
  qualitySelected: string;
  bandwidthUsed: number;
  bufferingEvents: number;
  watchTime: number;
  completionRate: number;
  timestamp: Date;
}

class ShortVideosService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private qualityProfiles: Map<string, VideoQualityProfile>;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Short-Videos-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.initializeQualityProfiles();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private initializeQualityProfiles(): void {
    this.qualityProfiles = new Map();
    
    // Mobile-optimized profiles
    this.qualityProfiles.set('mobile_240p', {
      id: 'mobile_240p',
      name: 'Mobile 240p',
      resolution: '426x240',
      bitrate: '200k',
      fps: 24,
      codec: 'libx264',
      preset: 'ultrafast',
      crf: 28,
      maxFileSize: 5 * 1024 * 1024, // 5MB
      targetAudience: 'mobile'
    });

    this.qualityProfiles.set('mobile_360p', {
      id: 'mobile_360p',
      name: 'Mobile 360p',
      resolution: '640x360',
      bitrate: '400k',
      fps: 24,
      codec: 'libx264',
      preset: 'fast',
      crf: 26,
      maxFileSize: 10 * 1024 * 1024, // 10MB
      targetAudience: 'mobile'
    });

    this.qualityProfiles.set('mobile_480p', {
      id: 'mobile_480p',
      name: 'Mobile 480p',
      resolution: '854x480',
      bitrate: '800k',
      fps: 30,
      codec: 'libx264',
      preset: 'fast',
      crf: 24,
      maxFileSize: 20 * 1024 * 1024, // 20MB
      targetAudience: 'mobile'
    });

    // Desktop profiles
    this.qualityProfiles.set('desktop_720p', {
      id: 'desktop_720p',
      name: 'HD 720p',
      resolution: '1280x720',
      bitrate: '1500k',
      fps: 30,
      codec: 'libx264',
      preset: 'medium',
      crf: 22,
      maxFileSize: 50 * 1024 * 1024, // 50MB
      targetAudience: 'desktop'
    });

    this.qualityProfiles.set('desktop_1080p', {
      id: 'desktop_1080p',
      name: 'Full HD 1080p',
      resolution: '1920x1080',
      bitrate: '3000k',
      fps: 30,
      codec: 'libx264',
      preset: 'slow',
      crf: 20,
      maxFileSize: 100 * 1024 * 1024, // 100MB
      targetAudience: 'desktop'
    });

    // Premium profiles
    this.qualityProfiles.set('premium_1080p', {
      id: 'premium_1080p',
      name: 'Premium 1080p',
      resolution: '1920x1080',
      bitrate: '5000k',
      fps: 60,
      codec: 'libx264',
      preset: 'slow',
      crf: 18,
      maxFileSize: 200 * 1024 * 1024, // 200MB
      targetAudience: 'premium'
    });

    // Data saver profiles
    this.qualityProfiles.set('data_saver_180p', {
      id: 'data_saver_180p',
      name: 'Data Saver 180p',
      resolution: '320x180',
      bitrate: '100k',
      fps: 15,
      codec: 'libx264',
      preset: 'ultrafast',
      crf: 30,
      maxFileSize: 2 * 1024 * 1024, // 2MB
      targetAudience: 'data_saver'
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '100mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '100mb' }));
    this.app.use(requestLogger('Short-Videos-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Short Videos Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Video upload and processing
    this.app.post('/upload', authenticateToken, this.uploadShortVideo.bind(this));
    this.app.post('/process/:videoId', authenticateToken, this.processVideo.bind(this));
    this.app.get('/processing/:jobId', authenticateToken, this.getProcessingStatus.bind(this));
    
    // Video streaming and quality
    this.app.get('/stream/:videoId', authenticateToken, this.getStreamingUrl.bind(this));
    this.app.get('/quality-profiles', this.getQualityProfiles.bind(this));
    this.app.post('/quality-profiles/recommend', authenticateToken, this.recommendQualityProfile.bind(this));
    
    // User preferences
    this.app.get('/preferences', authenticateToken, this.getUserPreferences.bind(this));
    this.app.put('/preferences', authenticateToken, this.updateUserPreferences.bind(this));
    this.app.post('/preferences/auto-detect', authenticateToken, this.autoDetectPreferences.bind(this));
    
    // Video analytics
    this.app.post('/analytics/watch', authenticateToken, this.trackVideoWatch.bind(this));
    this.app.get('/analytics/:videoId', authenticateToken, this.getVideoAnalytics.bind(this));
    this.app.get('/analytics/user/:userId', authenticateToken, this.getUserVideoAnalytics.bind(this));
    
    // Adaptive streaming
    this.app.get('/adaptive/:videoId', authenticateToken, this.getAdaptiveStream.bind(this));
    this.app.post('/adaptive/bandwidth', authenticateToken, this.updateBandwidthInfo.bind(this));
    
    // Video management
    this.app.get('/videos', authenticateToken, this.getUserVideos.bind(this));
    this.app.get('/videos/:videoId', authenticateToken, this.getVideoDetails.bind(this));
    this.app.delete('/videos/:videoId', authenticateToken, this.deleteVideo.bind(this));
    this.app.post('/videos/:videoId/optimize', authenticateToken, this.optimizeVideo.bind(this));
  }

  private async uploadShortVideo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { title, description, duration, category, hashtags } = req.body;

      if (!req.file) {
        throw new CustomError('Video file is required', 400, 'MISSING_FILE');
      }

      // Validate video file
      if (!req.file.mimetype.startsWith('video/')) {
        throw new CustomError('Only video files are allowed', 400, 'INVALID_FILE_TYPE');
      }

      // Check file size (max 500MB for shorts)
      const maxSize = 500 * 1024 * 1024; // 500MB
      if (req.file.size > maxSize) {
        throw new CustomError('Video file too large. Maximum size is 500MB', 400, 'FILE_TOO_LARGE');
      }

      // Get video metadata
      const metadata = await this.extractVideoMetadata(req.file.buffer);
      
      // Create video record
      const videoId = uuidv4();
      const video = {
        id: videoId,
        user_id: userId,
        title: title || 'Untitled Short Video',
        description: description || '',
        duration: duration || metadata.duration,
        category: category || 'general',
        hashtags: hashtags || [],
        original_filename: req.file.originalname,
        file_size: req.file.size,
        mime_type: req.file.mimetype,
        resolution: metadata.resolution,
        fps: metadata.fps,
        bitrate: metadata.bitrate,
        status: 'uploaded',
        created_at: new Date()
      };

      await this.db('short_videos').insert(video);

      // Store original video temporarily
      const tempKey = `video_temp:${videoId}`;
      await this.redis.setex(tempKey, 3600, req.file.buffer.toString('base64')); // 1 hour

      // Get user preferences for automatic processing
      const userPrefs = await this.getUserVideoPreferences(userId);
      
      // Auto-process if user has preferences
      if (userPrefs.autoQuality) {
        const recommendedProfiles = await this.recommendQualityProfilesForUser(userId, metadata);
        await this.queueVideoProcessing(videoId, userId, recommendedProfiles);
      }

      this.logger.info('Short video uploaded', { userId, videoId, fileSize: req.file.size });
      res.json({
        success: true,
        videoId,
        message: 'Video uploaded successfully',
        metadata,
        autoProcessing: userPrefs.autoQuality,
        recommendedProfiles: userPrefs.autoQuality ? await this.recommendQualityProfilesForUser(userId, metadata) : []
      });

    } catch (error) {
      this.logger.error('Upload short video error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async processVideo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const { qualityProfiles } = req.body;
      const userId = req.user!.userId;

      // Verify video ownership
      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Validate quality profiles
      const validProfiles = qualityProfiles.filter((profile: string) => 
        this.qualityProfiles.has(profile)
      );

      if (validProfiles.length === 0) {
        throw new CustomError('No valid quality profiles provided', 400, 'INVALID_PROFILES');
      }

      // Queue processing job
      const jobId = await this.queueVideoProcessing(videoId, userId, validProfiles);

      this.logger.info('Video processing queued', { userId, videoId, jobId, profiles: validProfiles });
      res.json({
        success: true,
        jobId,
        message: 'Video processing queued successfully',
        estimatedTime: '5-15 minutes'
      });

    } catch (error) {
      this.logger.error('Process video error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getProcessingStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const userId = req.user!.userId;

      const job = await this.db('video_processing_jobs')
        .where({ id: jobId, user_id: userId })
        .first();

      if (!job) {
        throw new CustomError('Processing job not found', 404, 'JOB_NOT_FOUND');
      }

      res.json({
        id: job.id,
        status: job.status,
        progress: job.progress,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error,
        processedVideos: JSON.parse(job.processed_videos || '[]')
      });

    } catch (error) {
      this.logger.error('Get processing status error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getStreamingUrl(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;
      const { quality, deviceType, networkType } = req.query;

      // Verify video access
      const video = await this.db('short_videos')
        .where({ id: videoId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Check if user can access video (public or following)
      if (video.user_id !== userId) {
        const isPublic = await this.isVideoPublic(videoId);
        if (!isPublic) {
          const isFollowing = await this.isUserFollowing(userId, video.user_id);
          if (!isFollowing) {
            throw new CustomError('Access denied', 403, 'ACCESS_DENIED');
          }
        }
      }

      // Get user preferences for quality selection
      const userPrefs = await this.getUserVideoPreferences(userId);
      
      // Determine optimal quality
      const optimalQuality = await this.determineOptimalQuality(
        userId, 
        quality as string, 
        deviceType as string, 
        networkType as string,
        userPrefs
      );

      // Get processed video URL
      const processedVideo = await this.getProcessedVideoUrl(videoId, optimalQuality);

      if (!processedVideo) {
        // Fallback to original video
        const originalUrl = await this.getOriginalVideoUrl(videoId);
        res.json({
          videoId,
          quality: 'original',
          url: originalUrl,
          isOriginal: true,
          message: 'Using original video quality'
        });
        return;
      }

      // Track quality selection
      await this.trackQualitySelection(userId, videoId, optimalQuality);

      res.json({
        videoId,
        quality: optimalQuality,
        url: processedVideo.url,
        thumbnail: processedVideo.thumbnail,
        duration: processedVideo.duration,
        fileSize: processedVideo.fileSize,
        isOriginal: false
      });

    } catch (error) {
      this.logger.error('Get streaming URL error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getQualityProfiles(req: express.Request, res: express.Response): Promise<void> {
    try {
      const profiles = Array.from(this.qualityProfiles.values());
      res.json(profiles);
    } catch (error) {
      this.logger.error('Get quality profiles error', { error: error.message });
      throw error;
    }
  }

  private async recommendQualityProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { deviceType, networkType, bandwidth } = req.body;

      const recommendations = await this.generateQualityRecommendations(
        userId, 
        deviceType, 
        networkType, 
        bandwidth
      );

      res.json({
        recommendations,
        userPreferences: await this.getUserVideoPreferences(userId)
      });

    } catch (error) {
      this.logger.error('Recommend quality profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getUserPreferences(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const preferences = await this.getUserVideoPreferences(userId);
      res.json(preferences);
    } catch (error) {
      this.logger.error('Get user preferences error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async updateUserPreferences(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { preferredQuality, dataSaverMode, autoQuality, maxResolution, bandwidthLimit, deviceType } = req.body;

      const preferences: UserVideoPreferences = {
        userId,
        preferredQuality: preferredQuality || 'auto',
        dataSaverMode: dataSaverMode || false,
        autoQuality: autoQuality || true,
        maxResolution: maxResolution || '1080p',
        bandwidthLimit: bandwidthLimit || 0,
        deviceType: deviceType || 'mobile',
        networkType: 'unknown',
        lastUpdated: new Date()
      };

      await this.db('user_video_preferences')
        .where({ user_id: userId })
        .del();

      await this.db('user_video_preferences').insert({
        user_id: userId,
        preferred_quality: preferences.preferredQuality,
        data_saver_mode: preferences.dataSaverMode,
        auto_quality: preferences.autoQuality,
        max_resolution: preferences.maxResolution,
        bandwidth_limit: preferences.bandwidthLimit,
        device_type: preferences.deviceType,
        network_type: preferences.networkType,
        last_updated: preferences.lastUpdated
      });

      // Clear cache
      await this.redis.del(`user_preferences:${userId}`);

      this.logger.info('User video preferences updated', { userId, preferences });
      res.json({ success: true, message: 'Preferences updated successfully' });

    } catch (error) {
      this.logger.error('Update user preferences error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async autoDetectPreferences(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { deviceInfo, networkInfo, bandwidthTest } = req.body;

      // Analyze user's device and network capabilities
      const detectedPrefs = await this.analyzeUserCapabilities(
        userId, 
        deviceInfo, 
        networkInfo, 
        bandwidthTest
      );

      // Update preferences
      await this.updateUserPreferences(req, res);

      res.json({
        success: true,
        detectedPreferences: detectedPrefs,
        message: 'Preferences auto-detected and updated'
      });

    } catch (error) {
      this.logger.error('Auto detect preferences error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async trackVideoWatch(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoId, qualitySelected, bandwidthUsed, bufferingEvents, watchTime, completionRate } = req.body;

      const analytics: VideoAnalytics = {
        userId,
        videoId,
        qualitySelected,
        bandwidthUsed,
        bufferingEvents,
        watchTime,
        completionRate,
        timestamp: new Date()
      };

      await this.db('video_analytics').insert({
        user_id: userId,
        video_id: videoId,
        quality_selected: qualitySelected,
        bandwidth_used: bandwidthUsed,
        buffering_events: bufferingEvents,
        watch_time: watchTime,
        completion_rate: completionRate,
        timestamp: new Date()
      });

      // Update user's quality preferences based on analytics
      await this.updateUserQualityPreferences(userId, analytics);

      res.json({ success: true, message: 'Analytics tracked successfully' });

    } catch (error) {
      this.logger.error('Track video watch error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getVideoAnalytics(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      // Verify video ownership
      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      const analytics = await this.db('video_analytics')
        .where({ video_id: videoId })
        .orderBy('timestamp', 'desc')
        .limit(100);

      // Aggregate analytics
      const aggregated = this.aggregateVideoAnalytics(analytics);

      res.json({
        videoId,
        totalViews: analytics.length,
        aggregatedAnalytics: aggregated,
        recentAnalytics: analytics.slice(0, 20)
      });

    } catch (error) {
      this.logger.error('Get video analytics error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getUserVideoAnalytics(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const currentUserId = req.user!.userId;

      // Check if user can view analytics (own profile or admin)
      if (userId !== currentUserId) {
        const user = await this.db('users')
          .where({ id: currentUserId })
          .first();
        
        if (user.role !== 'admin' && user.role !== 'super_admin') {
          throw new CustomError('Access denied', 403, 'ACCESS_DENIED');
        }
      }

      const analytics = await this.db('video_analytics')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc')
        .limit(1000);

      const aggregated = this.aggregateUserVideoAnalytics(analytics);

      res.json({
        userId,
        totalVideos: analytics.length,
        aggregatedAnalytics: aggregated,
        qualityPreferences: await this.getUserVideoPreferences(userId)
      });

    } catch (error) {
      this.logger.error('Get user video analytics error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getAdaptiveStream(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      // Get all available quality versions
      const processedVideos = await this.db('processed_videos')
        .where({ original_video_id: videoId })
        .orderBy('bitrate', 'desc');

      if (processedVideos.length === 0) {
        throw new CustomError('No processed versions available', 404, 'NO_PROCESSED_VERSIONS');
      }

      // Generate HLS manifest
      const manifest = this.generateHLSManifest(processedVideos, videoId);

      res.json({
        videoId,
        manifestUrl: `https://stream.infliq.com/${videoId}/manifest.m3u8`,
        manifest,
        availableQualities: processedVideos.map(v => ({
          quality: v.quality_profile,
          url: v.file_url,
          bitrate: v.bitrate,
          resolution: v.resolution
        }))
      });

    } catch (error) {
      this.logger.error('Get adaptive stream error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async updateBandwidthInfo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { bandwidth, networkType, latency } = req.body;

      // Update user's network info
      await this.db('user_network_info')
        .where({ user_id: userId })
        .del();

      await this.db('user_network_info').insert({
        user_id: userId,
        bandwidth: bandwidth,
        network_type: networkType,
        latency: latency,
        last_updated: new Date()
      });

      // Update preferences if needed
      const userPrefs = await this.getUserVideoPreferences(userId);
      if (userPrefs.autoQuality) {
        const optimalQuality = await this.determineOptimalQualityFromBandwidth(bandwidth, networkType);
        if (optimalQuality !== userPrefs.preferredQuality) {
          await this.updateUserPreferences(req, res);
        }
      }

      res.json({ success: true, message: 'Bandwidth info updated' });

    } catch (error) {
      this.logger.error('Update bandwidth info error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getUserVideos(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      const videos = await this.db('short_videos')
        .where({ user_id: userId })
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get processing status for each video
      const videosWithStatus = await Promise.all(
        videos.map(async (video) => {
          const processingJob = await this.db('video_processing_jobs')
            .where({ original_video_id: video.id })
            .orderBy('created_at', 'desc')
            .first();

          return {
            ...video,
            processingStatus: processingJob ? {
              status: processingJob.status,
              progress: processingJob.progress
            } : null
          };
        })
      );

      res.json(videosWithStatus);

    } catch (error) {
      this.logger.error('Get user videos error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getVideoDetails(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      const video = await this.db('short_videos')
        .where({ id: videoId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Check access
      if (video.user_id !== userId) {
        const isPublic = await this.isVideoPublic(videoId);
        if (!isPublic) {
          const isFollowing = await this.isUserFollowing(userId, video.user_id);
          if (!isFollowing) {
            throw new CustomError('Access denied', 403, 'ACCESS_DENIED');
          }
        }
      }

      // Get processed versions
      const processedVersions = await this.db('processed_videos')
        .where({ original_video_id: videoId });

      // Get analytics
      const analytics = await this.db('video_analytics')
        .where({ video_id: videoId })
        .orderBy('timestamp', 'desc')
        .limit(50);

      res.json({
        ...video,
        processedVersions,
        analytics: {
          totalViews: analytics.length,
          averageWatchTime: analytics.reduce((sum, a) => sum + a.watch_time, 0) / analytics.length,
          completionRate: analytics.reduce((sum, a) => sum + a.completion_rate, 0) / analytics.length
        }
      });

    } catch (error) {
      this.logger.error('Get video details error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async deleteVideo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Delete processed versions
      await this.db('processed_videos')
        .where({ original_video_id: videoId })
        .del();

      // Delete processing jobs
      await this.db('video_processing_jobs')
        .where({ original_video_id: videoId })
        .del();

      // Delete analytics
      await this.db('video_analytics')
        .where({ video_id: videoId })
        .del();

      // Delete original video
      await this.db('short_videos')
        .where({ id: videoId })
        .del();

      // TODO: Delete files from storage

      this.logger.info('Video deleted', { userId, videoId });
      res.json({ success: true, message: 'Video deleted successfully' });

    } catch (error) {
      this.logger.error('Delete video error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async optimizeVideo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Get user analytics to determine optimal quality profiles
      const userAnalytics = await this.db('video_analytics')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc')
        .limit(100);

      const optimalProfiles = await this.determineOptimalProfilesFromAnalytics(userAnalytics);

      // Queue re-processing with optimal profiles
      const jobId = await this.queueVideoProcessing(videoId, userId, optimalProfiles);

      res.json({
        success: true,
        jobId,
        message: 'Video optimization queued',
        optimalProfiles
      });

    } catch (error) {
      this.logger.error('Optimize video error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private async extractVideoMetadata(buffer: Buffer): Promise<any> {
    return new Promise((resolve, reject) => {
      const tempPath = `/tmp/metadata_${uuidv4()}.mp4`;
      fs.writeFileSync(tempPath, buffer);

      ffmpeg.ffprobe(tempPath, (err, metadata) => {
        fs.unlinkSync(tempPath);
        
        if (err) {
          reject(err);
          return;
        }

        const videoStream = metadata.streams.find(s => s.codec_type === 'video');
        resolve({
          duration: metadata.format.duration,
          resolution: `${videoStream.width}x${videoStream.height}`,
          fps: eval(videoStream.r_frame_rate),
          bitrate: parseInt(metadata.format.bit_rate),
          codec: videoStream.codec_name
        });
      });
    });
  }

  private async getUserVideoPreferences(userId: string): Promise<UserVideoPreferences> {
    // Check cache first
    const cacheKey = `user_preferences:${userId}`;
    const cached = await this.redis.get(cacheKey);
    
    if (cached) {
      return JSON.parse(cached);
    }

    const prefs = await this.db('user_video_preferences')
      .where({ user_id: userId })
      .first();

    const defaultPrefs: UserVideoPreferences = {
      userId,
      preferredQuality: 'auto',
      dataSaverMode: false,
      autoQuality: true,
      maxResolution: '1080p',
      bandwidthLimit: 0,
      deviceType: 'mobile',
      networkType: 'unknown',
      lastUpdated: new Date()
    };

    const result = prefs ? {
      userId: prefs.user_id,
      preferredQuality: prefs.preferred_quality,
      dataSaverMode: prefs.data_saver_mode,
      autoQuality: prefs.auto_quality,
      maxResolution: prefs.max_resolution,
      bandwidthLimit: prefs.bandwidth_limit,
      deviceType: prefs.device_type,
      networkType: prefs.network_type,
      lastUpdated: prefs.last_updated
    } : defaultPrefs;

    // Cache for 5 minutes
    await this.redis.setex(cacheKey, 300, JSON.stringify(result));
    return result;
  }

  private async recommendQualityProfilesForUser(userId: string, metadata: any): Promise<string[]> {
    const userPrefs = await this.getUserVideoPreferences(userId);
    const recommendations = [];

    // Based on user preferences and device capabilities
    if (userPrefs.dataSaverMode) {
      recommendations.push('data_saver_180p', 'mobile_240p');
    } else if (userPrefs.deviceType === 'mobile') {
      recommendations.push('mobile_360p', 'mobile_480p');
    } else if (userPrefs.deviceType === 'desktop') {
      recommendations.push('desktop_720p', 'desktop_1080p');
    } else {
      recommendations.push('mobile_480p', 'desktop_720p');
    }

    return recommendations;
  }

  private async queueVideoProcessing(videoId: string, userId: string, qualityProfiles: string[]): Promise<string> {
    const jobId = uuidv4();
    
    await this.db('video_processing_jobs').insert({
      id: jobId,
      user_id: userId,
      original_video_id: videoId,
      status: 'queued',
      progress: 0,
      quality_profiles: JSON.stringify(qualityProfiles),
      processed_videos: JSON.stringify([]),
      created_at: new Date()
    });

    // Start processing asynchronously
    setTimeout(() => this.processVideoJob(jobId), 1000);
    
    return jobId;
  }

  private async processVideoJob(jobId: string): Promise<void> {
    try {
      const job = await this.db('video_processing_jobs')
        .where({ id: jobId })
        .first();

      if (!job) return;

      // Update status to processing
      await this.db('video_processing_jobs')
        .where({ id: jobId })
        .update({
          status: 'processing',
          started_at: new Date(),
          progress: 10
        });

      // Get original video
      const video = await this.db('short_videos')
        .where({ id: job.original_video_id })
        .first();

      if (!video) {
        throw new Error('Original video not found');
      }

      // Get video buffer from Redis
      const tempKey = `video_temp:${video.id}`;
      const videoBuffer = await this.redis.get(tempKey);
      
      if (!videoBuffer) {
        throw new Error('Video buffer not found');
      }

      const buffer = Buffer.from(videoBuffer, 'base64');
      const qualityProfiles = JSON.parse(job.quality_profiles);
      const processedVideos = [];

      // Process each quality profile
      for (let i = 0; i < qualityProfiles.length; i++) {
        const profileId = qualityProfiles[i];
        const profile = this.qualityProfiles.get(profileId);
        
        if (!profile) continue;

        const processedVideo = await this.processVideoWithProfile(buffer, profile, video.id);
        processedVideos.push(processedVideo);

        // Update progress
        const progress = Math.floor(((i + 1) / qualityProfiles.length) * 90) + 10;
        await this.db('video_processing_jobs')
          .where({ id: jobId })
          .update({ progress });
      }

      // Update job as completed
      await this.db('video_processing_jobs')
        .where({ id: jobId })
        .update({
          status: 'completed',
          completed_at: new Date(),
          progress: 100,
          processed_videos: JSON.stringify(processedVideos)
        });

      // Clean up temp video
      await this.redis.del(tempKey);

      this.logger.info('Video processing completed', { jobId, processedCount: processedVideos.length });

    } catch (error) {
      this.logger.error('Process video job error', { error: error.message, jobId });
      
      await this.db('video_processing_jobs')
        .where({ id: jobId })
        .update({
          status: 'failed',
          error: error.message,
          completed_at: new Date()
        });
    }
  }

  private async processVideoWithProfile(buffer: Buffer, profile: VideoQualityProfile, videoId: string): Promise<ProcessedVideo> {
    return new Promise((resolve, reject) => {
      const tempInputPath = `/tmp/input_${uuidv4()}.mp4`;
      const tempOutputPath = `/tmp/output_${uuidv4()}.mp4`;
      const tempThumbnailPath = `/tmp/thumb_${uuidv4()}.jpg`;

      fs.writeFileSync(tempInputPath, buffer);

      const command = ffmpeg(tempInputPath)
        .size(profile.resolution)
        .fps(profile.fps)
        .videoCodec(profile.codec)
        .audioCodec('aac')
        .videoBitrate(profile.bitrate)
        .audioBitrate('128k')
        .format('mp4')
        .outputOptions([
          `-preset ${profile.preset}`,
          `-crf ${profile.crf}`,
          '-movflags +faststart'
        ])
        .screenshots({
          timestamps: ['10%'],
          filename: 'thumb.jpg',
          folder: '/tmp',
          size: '320x240'
        });

      command
        .on('end', async () => {
          try {
            const outputBuffer = fs.readFileSync(tempOutputPath);
            const thumbnailBuffer = fs.readFileSync(tempThumbnailPath);

            // Upload to storage
            const videoUrl = await this.uploadToStorage(outputBuffer, `processed/${videoId}/${profile.id}.mp4`);
            const thumbnailUrl = await this.uploadToStorage(thumbnailBuffer, `thumbnails/${videoId}/${profile.id}.jpg`);

            // Get file info
            const stats = fs.statSync(tempOutputPath);
            const duration = await this.getVideoDuration(tempOutputPath);

            // Save to database
            const processedVideoId = uuidv4();
            await this.db('processed_videos').insert({
              id: processedVideoId,
              original_video_id: videoId,
              quality_profile: profile.id,
              file_url: videoUrl,
              thumbnail_url: thumbnailUrl,
              file_size: stats.size,
              duration: duration,
              resolution: profile.resolution,
              bitrate: parseInt(profile.bitrate),
              created_at: new Date()
            });

            // Cleanup
            fs.unlinkSync(tempInputPath);
            fs.unlinkSync(tempOutputPath);
            fs.unlinkSync(tempThumbnailPath);

            resolve({
              qualityProfile: profile.id,
              fileUrl: videoUrl,
              fileSize: stats.size,
              duration: duration,
              resolution: profile.resolution,
              bitrate: parseInt(profile.bitrate),
              thumbnailUrl: thumbnailUrl
            });

          } catch (error) {
            reject(error);
          }
        })
        .on('error', (error) => {
          reject(error);
        })
        .save(tempOutputPath);
    });
  }

  private async determineOptimalQuality(
    userId: string, 
    requestedQuality: string, 
    deviceType: string, 
    networkType: string,
    userPrefs: UserVideoPreferences
  ): Promise<string> {
    // Priority order: user preference > device capability > network capability
    
    if (requestedQuality && requestedQuality !== 'auto') {
      return requestedQuality;
    }

    if (userPrefs.preferredQuality && userPrefs.preferredQuality !== 'auto') {
      return userPrefs.preferredQuality;
    }

    // Auto-determine based on device and network
    if (userPrefs.dataSaverMode) {
      return 'data_saver_180p';
    }

    if (deviceType === 'mobile') {
      if (networkType === 'cellular') {
        return 'mobile_360p';
      } else {
        return 'mobile_480p';
      }
    } else if (deviceType === 'desktop') {
      if (networkType === 'wifi') {
        return 'desktop_1080p';
      } else {
        return 'desktop_720p';
      }
    }

    return 'mobile_480p'; // Default fallback
  }

  private async getProcessedVideoUrl(videoId: string, quality: string): Promise<any> {
    return await this.db('processed_videos')
      .where({ original_video_id: videoId, quality_profile: quality })
      .first();
  }

  private async getOriginalVideoUrl(videoId: string): Promise<string> {
    // TODO: Implement original video URL generation
    return `https://storage.infliq.com/original/${videoId}.mp4`;
  }

  private async trackQualitySelection(userId: string, videoId: string, quality: string): Promise<void> {
    await this.db('quality_selections').insert({
      user_id: userId,
      video_id: videoId,
      quality_selected: quality,
      timestamp: new Date()
    });
  }

  private async generateQualityRecommendations(
    userId: string, 
    deviceType: string, 
    networkType: string, 
    bandwidth: number
  ): Promise<any[]> {
    const recommendations = [];
    
    // Analyze user's historical data
    const userAnalytics = await this.db('video_analytics')
      .where({ user_id: userId })
      .orderBy('timestamp', 'desc')
      .limit(50);

    const avgBandwidth = userAnalytics.reduce((sum, a) => sum + a.bandwidth_used, 0) / userAnalytics.length;
    const avgCompletionRate = userAnalytics.reduce((sum, a) => sum + a.completion_rate, 0) / userAnalytics.length;

    // Generate recommendations based on analysis
    if (avgCompletionRate < 0.7) {
      recommendations.push({
        quality: 'mobile_240p',
        reason: 'Low completion rate detected',
        priority: 'high'
      });
    }

    if (bandwidth < 1) { // Less than 1 Mbps
      recommendations.push({
        quality: 'data_saver_180p',
        reason: 'Low bandwidth detected',
        priority: 'high'
      });
    }

    if (deviceType === 'mobile' && networkType === 'wifi') {
      recommendations.push({
        quality: 'mobile_480p',
        reason: 'Optimal for mobile on WiFi',
        priority: 'medium'
      });
    }

    return recommendations;
  }

  private async analyzeUserCapabilities(
    userId: string, 
    deviceInfo: any, 
    networkInfo: any, 
    bandwidthTest: any
  ): Promise<any> {
    const capabilities = {
      deviceType: deviceInfo.type || 'mobile',
      maxResolution: this.determineMaxResolution(deviceInfo),
      recommendedQuality: 'auto',
      dataSaverMode: false,
      autoQuality: true
    };

    // Analyze bandwidth test results
    if (bandwidthTest && bandwidthTest.speed < 1) {
      capabilities.dataSaverMode = true;
      capabilities.recommendedQuality = 'data_saver_180p';
    } else if (bandwidthTest && bandwidthTest.speed > 5) {
      capabilities.recommendedQuality = 'desktop_1080p';
    } else {
      capabilities.recommendedQuality = 'mobile_480p';
    }

    return capabilities;
  }

  private determineMaxResolution(deviceInfo: any): string {
    if (deviceInfo.screenWidth >= 1920) return '1080p';
    if (deviceInfo.screenWidth >= 1280) return '720p';
    if (deviceInfo.screenWidth >= 854) return '480p';
    return '360p';
  }

  private async updateUserQualityPreferences(userId: string, analytics: VideoAnalytics): Promise<void> {
    // Analyze user's quality selection patterns
    const recentSelections = await this.db('quality_selections')
      .where({ user_id: userId })
      .orderBy('timestamp', 'desc')
      .limit(20);

    const qualityCounts = recentSelections.reduce((acc, selection) => {
      acc[selection.quality_selected] = (acc[selection.quality_selected] || 0) + 1;
      return acc;
    }, {});

    const mostUsedQuality = Object.keys(qualityCounts).reduce((a, b) => 
      qualityCounts[a] > qualityCounts[b] ? a : b
    );

    // Update user preferences if pattern is clear
    if (qualityCounts[mostUsedQuality] >= 10) {
      await this.db('user_video_preferences')
        .where({ user_id: userId })
        .update({
          preferred_quality: mostUsedQuality,
          last_updated: new Date()
        });

      await this.redis.del(`user_preferences:${userId}`);
    }
  }

  private aggregateVideoAnalytics(analytics: any[]): any {
    if (analytics.length === 0) return {};

    return {
      totalViews: analytics.length,
      averageWatchTime: analytics.reduce((sum, a) => sum + a.watch_time, 0) / analytics.length,
      averageCompletionRate: analytics.reduce((sum, a) => sum + a.completion_rate, 0) / analytics.length,
      averageBufferingEvents: analytics.reduce((sum, a) => sum + a.buffering_events, 0) / analytics.length,
      averageBandwidthUsed: analytics.reduce((sum, a) => sum + a.bandwidth_used, 0) / analytics.length,
      qualityDistribution: this.getQualityDistribution(analytics)
    };
  }

  private aggregateUserVideoAnalytics(analytics: any[]): any {
    if (analytics.length === 0) return {};

    return {
      totalVideos: analytics.length,
      averageWatchTime: analytics.reduce((sum, a) => sum + a.watch_time, 0) / analytics.length,
      averageCompletionRate: analytics.reduce((sum, a) => sum + a.completion_rate, 0) / analytics.length,
      preferredQuality: this.getMostUsedQuality(analytics),
      bandwidthPattern: this.analyzeBandwidthPattern(analytics)
    };
  }

  private getQualityDistribution(analytics: any[]): any {
    const distribution = {};
    analytics.forEach(a => {
      distribution[a.quality_selected] = (distribution[a.quality_selected] || 0) + 1;
    });
    return distribution;
  }

  private getMostUsedQuality(analytics: any[]): string {
    const qualityCounts = this.getQualityDistribution(analytics);
    return Object.keys(qualityCounts).reduce((a, b) => 
      qualityCounts[a] > qualityCounts[b] ? a : b
    );
  }

  private analyzeBandwidthPattern(analytics: any[]): any {
    const bandwidths = analytics.map(a => a.bandwidth_used);
    return {
      average: bandwidths.reduce((sum, b) => sum + b, 0) / bandwidths.length,
      min: Math.min(...bandwidths),
      max: Math.max(...bandwidths),
      median: bandwidths.sort((a, b) => a - b)[Math.floor(bandwidths.length / 2)]
    };
  }

  private generateHLSManifest(processedVideos: any[], videoId: string): string {
    let manifest = '#EXTM3U\n';
    manifest += '#EXT-X-VERSION:3\n';
    
    processedVideos.forEach(video => {
      manifest += `#EXT-X-STREAM-INF:BANDWIDTH=${video.bitrate * 1000},RESOLUTION=${video.resolution}\n`;
      manifest += `${video.quality_profile}/playlist.m3u8\n`;
    });

    return manifest;
  }

  private async determineOptimalQualityFromBandwidth(bandwidth: number, networkType: string): Promise<string> {
    if (bandwidth < 0.5) return 'data_saver_180p';
    if (bandwidth < 1) return 'mobile_240p';
    if (bandwidth < 2) return 'mobile_360p';
    if (bandwidth < 4) return 'mobile_480p';
    if (bandwidth < 8) return 'desktop_720p';
    return 'desktop_1080p';
  }

  private async determineOptimalProfilesFromAnalytics(analytics: any[]): Promise<string[]> {
    const qualityDistribution = this.getQualityDistribution(analytics);
    const sortedQualities = Object.keys(qualityDistribution)
      .sort((a, b) => qualityDistribution[b] - qualityDistribution[a]);

    // Return top 3 most used qualities
    return sortedQualities.slice(0, 3);
  }

  private async isVideoPublic(videoId: string): Promise<boolean> {
    const video = await this.db('short_videos')
      .where({ id: videoId })
      .first();
    
    return video ? !video.is_private : false;
  }

  private async isUserFollowing(followerId: string, followingId: string): Promise<boolean> {
    const follow = await this.db('follows')
      .where({ follower_id: followerId, following_id: followingId })
      .first();
    
    return !!follow;
  }

  private async uploadToStorage(buffer: Buffer, key: string): Promise<string> {
    // TODO: Implement actual S3 upload
    return `https://storage.infliq.com/${key}`;
  }

  private async getVideoDuration(filePath: string): Promise<number> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err, metadata) => {
        if (err) reject(err);
        else resolve(metadata.format.duration);
      });
    });
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3015;
    
    this.app.listen(port, () => {
      this.logger.info(`Short Videos Service started on port ${port}`, {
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

export default ShortVideosService;
