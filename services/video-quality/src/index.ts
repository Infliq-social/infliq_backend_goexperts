import express from 'express';
import ffmpeg from 'fluent-ffmpeg';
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

interface CompressionAlgorithm {
  id: string;
  name: string;
  codec: string;
  preset: string;
  crf: number;
  bitrate: string;
  description: string;
  useCase: 'mobile' | 'desktop' | 'streaming' | 'storage';
  efficiency: number; // 1-10 scale
}

interface QualityOptimizationProfile {
  id: string;
  name: string;
  targetDevice: 'mobile' | 'tablet' | 'desktop' | 'tv';
  targetNetwork: 'slow' | 'medium' | 'fast' | 'unlimited';
  resolution: string;
  bitrate: string;
  fps: number;
  algorithm: string;
  compressionRatio: number;
  qualityScore: number; // 1-100
}

interface UserQualityProfile {
  userId: string;
  deviceCapabilities: {
    screenResolution: string;
    maxBitrate: number;
    supportedCodecs: string[];
    storageSpace: number;
  };
  networkCapabilities: {
    averageBandwidth: number;
    latency: number;
    stability: number;
    dataLimit: number;
  };
  preferences: {
    qualityPreference: 'data_saver' | 'balanced' | 'high_quality';
    autoOptimization: boolean;
    compressionLevel: number;
  };
  lastUpdated: Date;
}

interface OptimizationJob {
  id: string;
  videoId: string;
  userId: string;
  algorithm: string;
  targetProfile: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  originalSize: number;
  optimizedSize: number;
  compressionRatio: number;
  qualityScore: number;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
}

class VideoQualityOptimizationService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private compressionAlgorithms: Map<string, CompressionAlgorithm>;
  private qualityProfiles: Map<string, QualityOptimizationProfile>;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Video-Quality-Optimization-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.initializeCompressionAlgorithms();
    this.initializeQualityProfiles();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private initializeCompressionAlgorithms(): void {
    this.compressionAlgorithms = new Map();
    
    // H.264 Algorithms
    this.compressionAlgorithms.set('h264_fast', {
      id: 'h264_fast',
      name: 'H.264 Fast',
      codec: 'libx264',
      preset: 'fast',
      crf: 23,
      bitrate: '1000k',
      description: 'Fast encoding with good quality',
      useCase: 'mobile',
      efficiency: 7
    });

    this.compressionAlgorithms.set('h264_balanced', {
      id: 'h264_balanced',
      name: 'H.264 Balanced',
      codec: 'libx264',
      preset: 'medium',
      crf: 21,
      bitrate: '2000k',
      description: 'Balanced encoding for general use',
      useCase: 'desktop',
      efficiency: 8
    });

    this.compressionAlgorithms.set('h264_high_quality', {
      id: 'h264_high_quality',
      name: 'H.264 High Quality',
      codec: 'libx264',
      preset: 'slow',
      crf: 18,
      bitrate: '4000k',
      description: 'High quality encoding for premium content',
      useCase: 'streaming',
      efficiency: 9
    });

    // H.265 Algorithms
    this.compressionAlgorithms.set('h265_efficient', {
      id: 'h265_efficient',
      name: 'H.265 Efficient',
      codec: 'libx265',
      preset: 'medium',
      crf: 25,
      bitrate: '800k',
      description: 'Efficient encoding with H.265',
      useCase: 'mobile',
      efficiency: 9
    });

    this.compressionAlgorithms.set('h265_ultra_efficient', {
      id: 'h265_ultra_efficient',
      name: 'H.265 Ultra Efficient',
      codec: 'libx265',
      preset: 'slow',
      crf: 22,
      bitrate: '1500k',
      description: 'Ultra efficient encoding for storage',
      useCase: 'storage',
      efficiency: 10
    });

    // VP9 Algorithms
    this.compressionAlgorithms.set('vp9_web', {
      id: 'vp9_web',
      name: 'VP9 Web',
      codec: 'libvpx-vp9',
      preset: 'medium',
      crf: 30,
      bitrate: '600k',
      description: 'Web-optimized VP9 encoding',
      useCase: 'streaming',
      efficiency: 8
    });

    // AV1 Algorithms (future-proof)
    this.compressionAlgorithms.set('av1_next_gen', {
      id: 'av1_next_gen',
      name: 'AV1 Next Gen',
      codec: 'libaom-av1',
      preset: 'medium',
      crf: 28,
      bitrate: '500k',
      description: 'Next-generation AV1 encoding',
      useCase: 'streaming',
      efficiency: 10
    });
  }

  private initializeQualityProfiles(): void {
    this.qualityProfiles = new Map();
    
    // Mobile Profiles
    this.qualityProfiles.set('mobile_data_saver', {
      id: 'mobile_data_saver',
      name: 'Mobile Data Saver',
      targetDevice: 'mobile',
      targetNetwork: 'slow',
      resolution: '480x270',
      bitrate: '200k',
      fps: 24,
      algorithm: 'h265_efficient',
      compressionRatio: 0.1,
      qualityScore: 60
    });

    this.qualityProfiles.set('mobile_standard', {
      id: 'mobile_standard',
      name: 'Mobile Standard',
      targetDevice: 'mobile',
      targetNetwork: 'medium',
      resolution: '854x480',
      bitrate: '800k',
      fps: 30,
      algorithm: 'h264_fast',
      compressionRatio: 0.3,
      qualityScore: 75
    });

    this.qualityProfiles.set('mobile_premium', {
      id: 'mobile_premium',
      name: 'Mobile Premium',
      targetDevice: 'mobile',
      targetNetwork: 'fast',
      resolution: '1280x720',
      bitrate: '1500k',
      fps: 30,
      algorithm: 'h264_balanced',
      compressionRatio: 0.5,
      qualityScore: 85
    });

    // Desktop Profiles
    this.qualityProfiles.set('desktop_standard', {
      id: 'desktop_standard',
      name: 'Desktop Standard',
      targetDevice: 'desktop',
      targetNetwork: 'medium',
      resolution: '1920x1080',
      bitrate: '3000k',
      fps: 30,
      algorithm: 'h264_balanced',
      compressionRatio: 0.6,
      qualityScore: 90
    });

    this.qualityProfiles.set('desktop_premium', {
      id: 'desktop_premium',
      name: 'Desktop Premium',
      targetDevice: 'desktop',
      targetNetwork: 'fast',
      resolution: '1920x1080',
      bitrate: '6000k',
      fps: 60,
      algorithm: 'h264_high_quality',
      compressionRatio: 0.8,
      qualityScore: 95
    });

    this.qualityProfiles.set('desktop_ultra', {
      id: 'desktop_ultra',
      name: 'Desktop Ultra',
      targetDevice: 'desktop',
      targetNetwork: 'unlimited',
      resolution: '2560x1440',
      bitrate: '12000k',
      fps: 60,
      algorithm: 'h265_ultra_efficient',
      compressionRatio: 0.9,
      qualityScore: 98
    });

    // Tablet Profiles
    this.qualityProfiles.set('tablet_standard', {
      id: 'tablet_standard',
      name: 'Tablet Standard',
      targetDevice: 'tablet',
      targetNetwork: 'medium',
      resolution: '1280x720',
      bitrate: '2000k',
      fps: 30,
      algorithm: 'h264_balanced',
      compressionRatio: 0.5,
      qualityScore: 80
    });

    // TV Profiles
    this.qualityProfiles.set('tv_4k', {
      id: 'tv_4k',
      name: 'TV 4K',
      targetDevice: 'tv',
      targetNetwork: 'unlimited',
      resolution: '3840x2160',
      bitrate: '20000k',
      fps: 60,
      algorithm: 'h265_ultra_efficient',
      compressionRatio: 0.95,
      qualityScore: 99
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '50mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '50mb' }));
    this.app.use(requestLogger('Video-Quality-Optimization-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Video Quality Optimization Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Compression algorithms
    this.app.get('/algorithms', this.getCompressionAlgorithms.bind(this));
    this.app.get('/algorithms/:algorithmId', this.getCompressionAlgorithm.bind(this));
    this.app.post('/algorithms/benchmark', authenticateToken, this.benchmarkAlgorithm.bind(this));
    
    // Quality profiles
    this.app.get('/profiles', this.getQualityProfiles.bind(this));
    this.app.get('/profiles/recommend', authenticateToken, this.recommendQualityProfile.bind(this));
    this.app.post('/profiles/custom', authenticateToken, this.createCustomProfile.bind(this));
    
    // User quality profiles
    this.app.get('/user-profile', authenticateToken, this.getUserQualityProfile.bind(this));
    this.app.put('/user-profile', authenticateToken, this.updateUserQualityProfile.bind(this));
    this.app.post('/user-profile/analyze', authenticateToken, this.analyzeUserCapabilities.bind(this));
    
    // Video optimization
    this.app.post('/optimize', authenticateToken, this.optimizeVideo.bind(this));
    this.app.get('/optimization/:jobId', authenticateToken, this.getOptimizationStatus.bind(this));
    this.app.post('/optimize/batch', authenticateToken, this.batchOptimizeVideos.bind(this));
    
    // Quality analysis
    this.app.post('/analyze-quality', authenticateToken, this.analyzeVideoQuality.bind(this));
    this.app.get('/quality-metrics/:videoId', authenticateToken, this.getQualityMetrics.bind(this));
    this.app.post('/quality-comparison', authenticateToken, this.compareVideoQuality.bind(this));
    
    // Adaptive optimization
    this.app.post('/adaptive-optimize', authenticateToken, this.adaptiveOptimize.bind(this));
    this.app.get('/optimization-history/:userId', authenticateToken, this.getOptimizationHistory.bind(this));
    
    // A/B Testing
    this.app.post('/ab-test', authenticateToken, this.createABTest.bind(this));
    this.app.get('/ab-test/:testId/results', authenticateToken, this.getABTestResults.bind(this));
  }

  private async getCompressionAlgorithms(req: express.Request, res: express.Response): Promise<void> {
    try {
      const algorithms = Array.from(this.compressionAlgorithms.values());
      res.json(algorithms);
    } catch (error) {
      this.logger.error('Get compression algorithms error', { error: error.message });
      throw error;
    }
  }

  private async getCompressionAlgorithm(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { algorithmId } = req.params;
      const algorithm = this.compressionAlgorithms.get(algorithmId);
      
      if (!algorithm) {
        throw new CustomError('Compression algorithm not found', 404, 'ALGORITHM_NOT_FOUND');
      }

      res.json(algorithm);
    } catch (error) {
      this.logger.error('Get compression algorithm error', { error: error.message });
      throw error;
    }
  }

  private async benchmarkAlgorithm(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { algorithmId, testVideoId } = req.body;
      const userId = req.user!.userId;

      const algorithm = this.compressionAlgorithms.get(algorithmId);
      if (!algorithm) {
        throw new CustomError('Compression algorithm not found', 404, 'ALGORITHM_NOT_FOUND');
      }

      // Get test video
      const testVideo = await this.db('test_videos')
        .where({ id: testVideoId })
        .first();

      if (!testVideo) {
        throw new CustomError('Test video not found', 404, 'TEST_VIDEO_NOT_FOUND');
      }

      // Run benchmark
      const benchmarkResult = await this.runAlgorithmBenchmark(algorithm, testVideo);

      // Store benchmark results
      await this.db('algorithm_benchmarks').insert({
        id: uuidv4(),
        user_id: userId,
        algorithm_id: algorithmId,
        test_video_id: testVideoId,
        encoding_time: benchmarkResult.encodingTime,
        file_size: benchmarkResult.fileSize,
        quality_score: benchmarkResult.qualityScore,
        compression_ratio: benchmarkResult.compressionRatio,
        cpu_usage: benchmarkResult.cpuUsage,
        memory_usage: benchmarkResult.memoryUsage,
        created_at: new Date()
      });

      res.json({
        algorithm: algorithm.name,
        benchmarkResult,
        message: 'Benchmark completed successfully'
      });

    } catch (error) {
      this.logger.error('Benchmark algorithm error', { error: error.message, userId: req.user?.userId });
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
      const { deviceType, networkType, contentType, priority } = req.query;

      // Get user's quality profile
      const userProfile = await this.getUserQualityProfileFromDB(userId);
      
      // Get user's viewing history for context
      const viewingHistory = await this.db('video_analytics')
        .where({ user_id: userId })
        .orderBy('timestamp', 'desc')
        .limit(100);

      // Generate recommendations
      const recommendations = await this.generateQualityRecommendations(
        userProfile,
        deviceType as string,
        networkType as string,
        contentType as string,
        priority as string,
        viewingHistory
      );

      res.json({
        recommendations,
        userProfile,
        context: {
          deviceType,
          networkType,
          contentType,
          priority
        }
      });

    } catch (error) {
      this.logger.error('Recommend quality profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async createCustomProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { name, targetDevice, targetNetwork, resolution, bitrate, fps, algorithm, description } = req.body;

      // Validate algorithm
      if (!this.compressionAlgorithms.has(algorithm)) {
        throw new CustomError('Invalid compression algorithm', 400, 'INVALID_ALGORITHM');
      }

      // Create custom profile
      const profileId = uuidv4();
      const customProfile: QualityOptimizationProfile = {
        id: profileId,
        name,
        targetDevice,
        targetNetwork,
        resolution,
        bitrate,
        fps,
        algorithm,
        compressionRatio: 0.5, // Default
        qualityScore: 80 // Default
      };

      // Store custom profile
      await this.db('custom_quality_profiles').insert({
        id: profileId,
        user_id: userId,
        name,
        target_device: targetDevice,
        target_network: targetNetwork,
        resolution,
        bitrate,
        fps,
        algorithm,
        description,
        created_at: new Date()
      });

      this.logger.info('Custom quality profile created', { userId, profileId, name });
      res.json({
        success: true,
        profileId,
        profile: customProfile,
        message: 'Custom quality profile created successfully'
      });

    } catch (error) {
      this.logger.error('Create custom profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getUserQualityProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const profile = await this.getUserQualityProfileFromDB(userId);
      res.json(profile);
    } catch (error) {
      this.logger.error('Get user quality profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async updateUserQualityProfile(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { deviceCapabilities, networkCapabilities, preferences } = req.body;

      const userProfile: UserQualityProfile = {
        userId,
        deviceCapabilities: deviceCapabilities || {},
        networkCapabilities: networkCapabilities || {},
        preferences: preferences || {},
        lastUpdated: new Date()
      };

      // Store or update user profile
      await this.db('user_quality_profiles')
        .where({ user_id: userId })
        .del();

      await this.db('user_quality_profiles').insert({
        user_id: userId,
        device_capabilities: JSON.stringify(userProfile.deviceCapabilities),
        network_capabilities: JSON.stringify(userProfile.networkCapabilities),
        preferences: JSON.stringify(userProfile.preferences),
        last_updated: userProfile.lastUpdated
      });

      // Clear cache
      await this.redis.del(`user_quality_profile:${userId}`);

      this.logger.info('User quality profile updated', { userId });
      res.json({ success: true, message: 'User quality profile updated successfully' });

    } catch (error) {
      this.logger.error('Update user quality profile error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async analyzeUserCapabilities(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { deviceInfo, networkInfo, performanceData } = req.body;

      // Analyze device capabilities
      const deviceCapabilities = await this.analyzeDeviceCapabilities(deviceInfo);
      
      // Analyze network capabilities
      const networkCapabilities = await this.analyzeNetworkCapabilities(networkInfo);
      
      // Analyze performance data
      const performanceAnalysis = await this.analyzePerformanceData(performanceData);

      // Generate recommendations
      const recommendations = await this.generateCapabilityRecommendations(
        deviceCapabilities,
        networkCapabilities,
        performanceAnalysis
      );

      res.json({
        deviceCapabilities,
        networkCapabilities,
        performanceAnalysis,
        recommendations,
        message: 'User capabilities analyzed successfully'
      });

    } catch (error) {
      this.logger.error('Analyze user capabilities error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async optimizeVideo(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoId, algorithm, targetProfile, optimizationLevel } = req.body;

      // Verify video ownership
      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Validate algorithm
      if (!this.compressionAlgorithms.has(algorithm)) {
        throw new CustomError('Invalid compression algorithm', 400, 'INVALID_ALGORITHM');
      }

      // Create optimization job
      const jobId = uuidv4();
      await this.db('optimization_jobs').insert({
        id: jobId,
        video_id: videoId,
        user_id: userId,
        algorithm,
        target_profile: targetProfile,
        status: 'queued',
        progress: 0,
        original_size: video.file_size,
        optimization_level: optimizationLevel || 'balanced',
        created_at: new Date()
      });

      // Start optimization process
      setTimeout(() => this.processOptimizationJob(jobId), 1000);

      this.logger.info('Video optimization queued', { userId, videoId, jobId, algorithm });
      res.json({
        success: true,
        jobId,
        message: 'Video optimization queued successfully',
        estimatedTime: '10-30 minutes'
      });

    } catch (error) {
      this.logger.error('Optimize video error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getOptimizationStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const userId = req.user!.userId;

      const job = await this.db('optimization_jobs')
        .where({ id: jobId, user_id: userId })
        .first();

      if (!job) {
        throw new CustomError('Optimization job not found', 404, 'JOB_NOT_FOUND');
      }

      res.json({
        id: job.id,
        status: job.status,
        progress: job.progress,
        algorithm: job.algorithm,
        targetProfile: job.target_profile,
        originalSize: job.original_size,
        optimizedSize: job.optimized_size,
        compressionRatio: job.compression_ratio,
        qualityScore: job.quality_score,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error
      });

    } catch (error) {
      this.logger.error('Get optimization status error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async batchOptimizeVideos(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoIds, algorithm, targetProfile, optimizationLevel } = req.body;

      if (!Array.isArray(videoIds) || videoIds.length === 0) {
        throw new CustomError('Video IDs array is required', 400, 'MISSING_VIDEO_IDS');
      }

      const jobIds = [];

      // Create optimization jobs for each video
      for (const videoId of videoIds) {
        const video = await this.db('short_videos')
          .where({ id: videoId, user_id: userId })
          .first();

        if (!video) continue;

        const jobId = uuidv4();
        await this.db('optimization_jobs').insert({
          id: jobId,
          video_id: videoId,
          user_id: userId,
          algorithm,
          target_profile: targetProfile,
          status: 'queued',
          progress: 0,
          original_size: video.file_size,
          optimization_level: optimizationLevel || 'balanced',
          created_at: new Date()
        });

        jobIds.push(jobId);
      }

      // Start batch processing
      setTimeout(() => this.processBatchOptimization(jobIds), 1000);

      this.logger.info('Batch video optimization queued', { userId, videoCount: videoIds.length, jobIds });
      res.json({
        success: true,
        jobIds,
        message: `Batch optimization queued for ${videoIds.length} videos`,
        estimatedTime: `${videoIds.length * 15}-${videoIds.length * 30} minutes`
      });

    } catch (error) {
      this.logger.error('Batch optimize videos error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async analyzeVideoQuality(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoId, analysisType } = req.body;

      // Verify video access
      const video = await this.db('short_videos')
        .where({ id: videoId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Check access permissions
      if (video.user_id !== userId) {
        const isPublic = await this.isVideoPublic(videoId);
        if (!isPublic) {
          const isFollowing = await this.isUserFollowing(userId, video.user_id);
          if (!isFollowing) {
            throw new CustomError('Access denied', 403, 'ACCESS_DENIED');
          }
        }
      }

      // Perform quality analysis
      const analysisResult = await this.performQualityAnalysis(video, analysisType);

      // Store analysis results
      await this.db('quality_analyses').insert({
        id: uuidv4(),
        video_id: videoId,
        user_id: userId,
        analysis_type: analysisType,
        results: JSON.stringify(analysisResult),
        created_at: new Date()
      });

      res.json({
        videoId,
        analysisType,
        results: analysisResult,
        message: 'Video quality analysis completed'
      });

    } catch (error) {
      this.logger.error('Analyze video quality error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getQualityMetrics(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { videoId } = req.params;
      const userId = req.user!.userId;

      // Verify video access
      const video = await this.db('short_videos')
        .where({ id: videoId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Get quality metrics
      const metrics = await this.db('quality_analyses')
        .where({ video_id: videoId })
        .orderBy('created_at', 'desc')
        .limit(10);

      // Get optimization history
      const optimizations = await this.db('optimization_jobs')
        .where({ video_id: videoId })
        .orderBy('created_at', 'desc')
        .limit(10);

      res.json({
        videoId,
        qualityMetrics: metrics.map(m => ({
          id: m.id,
          analysisType: m.analysis_type,
          results: JSON.parse(m.results),
          createdAt: m.created_at
        })),
        optimizationHistory: optimizations.map(o => ({
          id: o.id,
          algorithm: o.algorithm,
          targetProfile: o.target_profile,
          compressionRatio: o.compression_ratio,
          qualityScore: o.quality_score,
          status: o.status,
          createdAt: o.created_at
        }))
      });

    } catch (error) {
      this.logger.error('Get quality metrics error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async compareVideoQuality(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoIds, comparisonType } = req.body;

      if (!Array.isArray(videoIds) || videoIds.length < 2) {
        throw new CustomError('At least 2 video IDs are required for comparison', 400, 'INSUFFICIENT_VIDEOS');
      }

      // Verify video access
      const videos = await this.db('short_videos')
        .whereIn('id', videoIds)
        .where(function() {
          this.where('user_id', userId).orWhere('is_private', false);
        });

      if (videos.length !== videoIds.length) {
        throw new CustomError('Some videos not found or access denied', 404, 'VIDEOS_NOT_FOUND');
      }

      // Perform quality comparison
      const comparisonResult = await this.performQualityComparison(videos, comparisonType);

      res.json({
        videoIds,
        comparisonType,
        comparison: comparisonResult,
        message: 'Video quality comparison completed'
      });

    } catch (error) {
      this.logger.error('Compare video quality error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async adaptiveOptimize(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoId, userContext } = req.body;

      // Get user's quality profile
      const userProfile = await this.getUserQualityProfileFromDB(userId);
      
      // Get video analytics
      const videoAnalytics = await this.db('video_analytics')
        .where({ video_id: videoId })
        .orderBy('timestamp', 'desc')
        .limit(100);

      // Determine optimal algorithm and profile
      const optimizationStrategy = await this.determineOptimalStrategy(
        userProfile,
        videoAnalytics,
        userContext
      );

      // Create adaptive optimization job
      const jobId = uuidv4();
      await this.db('adaptive_optimization_jobs').insert({
        id: jobId,
        video_id: videoId,
        user_id: userId,
        strategy: JSON.stringify(optimizationStrategy),
        status: 'queued',
        progress: 0,
        created_at: new Date()
      });

      // Start adaptive optimization
      setTimeout(() => this.processAdaptiveOptimization(jobId), 1000);

      res.json({
        success: true,
        jobId,
        strategy: optimizationStrategy,
        message: 'Adaptive optimization queued successfully'
      });

    } catch (error) {
      this.logger.error('Adaptive optimize error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getOptimizationHistory(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { userId } = req.params;
      const currentUserId = req.user!.userId;

      // Check access permissions
      if (userId !== currentUserId) {
        const user = await this.db('users')
          .where({ id: currentUserId })
          .first();
        
        if (user.role !== 'admin' && user.role !== 'super_admin') {
          throw new CustomError('Access denied', 403, 'ACCESS_DENIED');
        }
      }

      const history = await this.db('optimization_jobs')
        .where({ user_id: userId })
        .orderBy('created_at', 'desc')
        .limit(100);

      // Aggregate statistics
      const stats = this.aggregateOptimizationStats(history);

      res.json({
        userId,
        history: history.map(job => ({
          id: job.id,
          videoId: job.video_id,
          algorithm: job.algorithm,
          targetProfile: job.target_profile,
          status: job.status,
          compressionRatio: job.compression_ratio,
          qualityScore: job.quality_score,
          createdAt: job.created_at
        })),
        statistics: stats
      });

    } catch (error) {
      this.logger.error('Get optimization history error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async createABTest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { videoId, testName, variants, duration, metrics } = req.body;

      // Verify video ownership
      const video = await this.db('short_videos')
        .where({ id: videoId, user_id: userId })
        .first();

      if (!video) {
        throw new CustomError('Video not found', 404, 'VIDEO_NOT_FOUND');
      }

      // Create A/B test
      const testId = uuidv4();
      await this.db('ab_tests').insert({
        id: testId,
        video_id: videoId,
        user_id: userId,
        test_name: testName,
        variants: JSON.stringify(variants),
        duration_days: duration,
        metrics: JSON.stringify(metrics),
        status: 'active',
        created_at: new Date()
      });

      // Generate variants
      await this.generateABTestVariants(testId, variants);

      this.logger.info('A/B test created', { userId, videoId, testId, testName });
      res.json({
        success: true,
        testId,
        message: 'A/B test created successfully'
      });

    } catch (error) {
      this.logger.error('Create A/B test error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getABTestResults(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { testId } = req.params;
      const userId = req.user!.userId;

      const test = await this.db('ab_tests')
        .where({ id: testId, user_id: userId })
        .first();

      if (!test) {
        throw new CustomError('A/B test not found', 404, 'TEST_NOT_FOUND');
      }

      // Get test results
      const results = await this.db('ab_test_results')
        .where({ test_id: testId })
        .orderBy('created_at', 'desc');

      // Analyze results
      const analysis = this.analyzeABTestResults(results, JSON.parse(test.variants));

      res.json({
        testId,
        testName: test.test_name,
        status: test.status,
        variants: JSON.parse(test.variants),
        results: results.map(r => ({
          variant: r.variant,
          metrics: JSON.parse(r.metrics),
          createdAt: r.created_at
        })),
        analysis,
        message: 'A/B test results retrieved successfully'
      });

    } catch (error) {
      this.logger.error('Get A/B test results error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private async getUserQualityProfileFromDB(userId: string): Promise<UserQualityProfile> {
    // Check cache first
    const cacheKey = `user_quality_profile:${userId}`;
    const cached = await this.redis.get(cacheKey);
    
    if (cached) {
      return JSON.parse(cached);
    }

    const profile = await this.db('user_quality_profiles')
      .where({ user_id: userId })
      .first();

    const defaultProfile: UserQualityProfile = {
      userId,
      deviceCapabilities: {
        screenResolution: '1920x1080',
        maxBitrate: 5000,
        supportedCodecs: ['h264', 'h265'],
        storageSpace: 100000000000 // 100GB
      },
      networkCapabilities: {
        averageBandwidth: 10,
        latency: 50,
        stability: 0.95,
        dataLimit: 10000000000 // 10GB
      },
      preferences: {
        qualityPreference: 'balanced',
        autoOptimization: true,
        compressionLevel: 5
      },
      lastUpdated: new Date()
    };

    const result = profile ? {
      userId: profile.user_id,
      deviceCapabilities: JSON.parse(profile.device_capabilities),
      networkCapabilities: JSON.parse(profile.network_capabilities),
      preferences: JSON.parse(profile.preferences),
      lastUpdated: profile.last_updated
    } : defaultProfile;

    // Cache for 10 minutes
    await this.redis.setex(cacheKey, 600, JSON.stringify(result));
    return result;
  }

  private async runAlgorithmBenchmark(algorithm: CompressionAlgorithm, testVideo: any): Promise<any> {
    // Simulate benchmark process
    const startTime = Date.now();
    
    // Simulate encoding time based on algorithm complexity
    const encodingTime = algorithm.preset === 'slow' ? 300 : algorithm.preset === 'medium' ? 180 : 60;
    
    // Simulate file size reduction
    const compressionRatio = algorithm.crf > 25 ? 0.1 : algorithm.crf > 20 ? 0.3 : 0.5;
    const fileSize = testVideo.file_size * compressionRatio;
    
    // Simulate quality score
    const qualityScore = 100 - algorithm.crf;
    
    // Simulate resource usage
    const cpuUsage = algorithm.preset === 'slow' ? 80 : algorithm.preset === 'medium' ? 60 : 40;
    const memoryUsage = algorithm.preset === 'slow' ? 2048 : algorithm.preset === 'medium' ? 1024 : 512;

    return {
      encodingTime,
      fileSize,
      qualityScore,
      compressionRatio,
      cpuUsage,
      memoryUsage
    };
  }

  private async generateQualityRecommendations(
    userProfile: UserQualityProfile,
    deviceType: string,
    networkType: string,
    contentType: string,
    priority: string,
    viewingHistory: any[]
  ): Promise<any[]> {
    const recommendations = [];

    // Analyze viewing patterns
    const avgCompletionRate = viewingHistory.reduce((sum, h) => sum + h.completion_rate, 0) / viewingHistory.length;
    const avgBandwidthUsed = viewingHistory.reduce((sum, h) => sum + h.bandwidth_used, 0) / viewingHistory.length;

    // Generate recommendations based on analysis
    if (avgCompletionRate < 0.7) {
      recommendations.push({
        profile: 'mobile_data_saver',
        reason: 'Low completion rate detected',
        priority: 'high',
        expectedImprovement: '25% better completion rate'
      });
    }

    if (userProfile.networkCapabilities.averageBandwidth < 2) {
      recommendations.push({
        profile: 'mobile_standard',
        reason: 'Low bandwidth environment',
        priority: 'high',
        expectedImprovement: 'Reduced buffering'
      });
    }

    if (deviceType === 'desktop' && networkType === 'wifi') {
      recommendations.push({
        profile: 'desktop_premium',
        reason: 'High-end device with good connection',
        priority: 'medium',
        expectedImprovement: 'Better visual quality'
      });
    }

    return recommendations;
  }

  private async analyzeDeviceCapabilities(deviceInfo: any): Promise<any> {
    return {
      screenResolution: deviceInfo.screenResolution || '1920x1080',
      maxBitrate: this.calculateMaxBitrate(deviceInfo),
      supportedCodecs: this.detectSupportedCodecs(deviceInfo),
      storageSpace: deviceInfo.storageSpace || 100000000000,
      cpuCores: deviceInfo.cpuCores || 4,
      memoryGB: deviceInfo.memoryGB || 8
    };
  }

  private async analyzeNetworkCapabilities(networkInfo: any): Promise<any> {
    return {
      averageBandwidth: networkInfo.bandwidth || 10,
      latency: networkInfo.latency || 50,
      stability: networkInfo.stability || 0.95,
      dataLimit: networkInfo.dataLimit || 10000000000,
      networkType: networkInfo.type || 'wifi'
    };
  }

  private async analyzePerformanceData(performanceData: any): Promise<any> {
    return {
      averageFPS: performanceData.averageFPS || 30,
      droppedFrames: performanceData.droppedFrames || 0,
      bufferingEvents: performanceData.bufferingEvents || 0,
      cpuUsage: performanceData.cpuUsage || 50,
      memoryUsage: performanceData.memoryUsage || 1024
    };
  }

  private async generateCapabilityRecommendations(
    deviceCapabilities: any,
    networkCapabilities: any,
    performanceAnalysis: any
  ): Promise<any[]> {
    const recommendations = [];

    // Device-based recommendations
    if (deviceCapabilities.maxBitrate < 2000) {
      recommendations.push({
        type: 'device',
        recommendation: 'Use mobile-optimized profiles',
        reason: 'Device has limited processing power',
        priority: 'high'
      });
    }

    // Network-based recommendations
    if (networkCapabilities.averageBandwidth < 2) {
      recommendations.push({
        type: 'network',
        recommendation: 'Enable data saver mode',
        reason: 'Low bandwidth connection detected',
        priority: 'high'
      });
    }

    // Performance-based recommendations
    if (performanceAnalysis.droppedFrames > 10) {
      recommendations.push({
        type: 'performance',
        recommendation: 'Reduce video quality',
        reason: 'High frame drop rate detected',
        priority: 'medium'
      });
    }

    return recommendations;
  }

  private async processOptimizationJob(jobId: string): Promise<void> {
    try {
      const job = await this.db('optimization_jobs')
        .where({ id: jobId })
        .first();

      if (!job) return;

      // Update status to processing
      await this.db('optimization_jobs')
        .where({ id: jobId })
        .update({
          status: 'processing',
          started_at: new Date(),
          progress: 10
        });

      // Get video
      const video = await this.db('short_videos')
        .where({ id: job.video_id })
        .first();

      if (!video) {
        throw new Error('Video not found');
      }

      // Get algorithm
      const algorithm = this.compressionAlgorithms.get(job.algorithm);
      if (!algorithm) {
        throw new Error('Algorithm not found');
      }

      // Simulate optimization process
      await this.simulateOptimizationProcess(jobId, video, algorithm);

      // Update job as completed
      await this.db('optimization_jobs')
        .where({ id: jobId })
        .update({
          status: 'completed',
          completed_at: new Date(),
          progress: 100,
          optimized_size: Math.floor(video.file_size * 0.3), // 30% of original
          compression_ratio: 0.3,
          quality_score: 85
        });

      this.logger.info('Video optimization completed', { jobId });

    } catch (error) {
      this.logger.error('Process optimization job error', { error: error.message, jobId });
      
      await this.db('optimization_jobs')
        .where({ id: jobId })
        .update({
          status: 'failed',
          error: error.message,
          completed_at: new Date()
        });
    }
  }

  private async simulateOptimizationProcess(jobId: string, video: any, algorithm: CompressionAlgorithm): Promise<void> {
    // Simulate processing steps
    const steps = ['Analyzing video', 'Applying compression', 'Optimizing quality', 'Generating output'];
    
    for (let i = 0; i < steps.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 2000)); // 2 seconds per step
      
      const progress = Math.floor(((i + 1) / steps.length) * 90) + 10;
      await this.db('optimization_jobs')
        .where({ id: jobId })
        .update({ progress });
    }
  }

  private async processBatchOptimization(jobIds: string[]): Promise<void> {
    for (const jobId of jobIds) {
      await this.processOptimizationJob(jobId);
    }
  }

  private async performQualityAnalysis(video: any, analysisType: string): Promise<any> {
    // Simulate quality analysis
    return {
      resolution: video.resolution,
      bitrate: video.bitrate,
      fps: video.fps,
      qualityScore: 85,
      compressionRatio: 0.3,
      artifacts: ['minimal'],
      recommendations: ['Consider H.265 encoding for better compression']
    };
  }

  private async performQualityComparison(videos: any[], comparisonType: string): Promise<any> {
    return {
      comparisonType,
      results: videos.map(video => ({
        videoId: video.id,
        resolution: video.resolution,
        bitrate: video.bitrate,
        qualityScore: 85,
        fileSize: video.file_size
      })),
      winner: videos[0].id,
      recommendation: 'Use H.265 encoding for better compression'
    };
  }

  private async determineOptimalStrategy(
    userProfile: UserQualityProfile,
    videoAnalytics: any[],
    userContext: any
  ): Promise<any> {
    return {
      algorithm: 'h264_balanced',
      targetProfile: 'mobile_standard',
      optimizationLevel: 'balanced',
      reasoning: 'Based on user preferences and viewing history'
    };
  }

  private async processAdaptiveOptimization(jobId: string): Promise<void> {
    // Similar to processOptimizationJob but with adaptive logic
    await this.processOptimizationJob(jobId);
  }

  private aggregateOptimizationStats(history: any[]): any {
    if (history.length === 0) return {};

    return {
      totalOptimizations: history.length,
      averageCompressionRatio: history.reduce((sum, h) => sum + (h.compression_ratio || 0), 0) / history.length,
      averageQualityScore: history.reduce((sum, h) => sum + (h.quality_score || 0), 0) / history.length,
      successRate: history.filter(h => h.status === 'completed').length / history.length,
      mostUsedAlgorithm: this.getMostUsedAlgorithm(history)
    };
  }

  private getMostUsedAlgorithm(history: any[]): string {
    const algorithmCounts = {};
    history.forEach(h => {
      algorithmCounts[h.algorithm] = (algorithmCounts[h.algorithm] || 0) + 1;
    });
    
    return Object.keys(algorithmCounts).reduce((a, b) => 
      algorithmCounts[a] > algorithmCounts[b] ? a : b
    );
  }

  private async generateABTestVariants(testId: string, variants: any[]): Promise<void> {
    for (const variant of variants) {
      await this.db('ab_test_variants').insert({
        id: uuidv4(),
        test_id: testId,
        variant_name: variant.name,
        algorithm: variant.algorithm,
        target_profile: variant.targetProfile,
        created_at: new Date()
      });
    }
  }

  private analyzeABTestResults(results: any[], variants: any[]): any {
    const analysis = {};
    
    variants.forEach(variant => {
      const variantResults = results.filter(r => r.variant === variant.name);
      analysis[variant.name] = {
        views: variantResults.length,
        averageQualityScore: variantResults.reduce((sum, r) => sum + r.metrics.qualityScore, 0) / variantResults.length,
        averageCompressionRatio: variantResults.reduce((sum, r) => sum + r.metrics.compressionRatio, 0) / variantResults.length
      };
    });

    return analysis;
  }

  private calculateMaxBitrate(deviceInfo: any): number {
    // Calculate based on device capabilities
    if (deviceInfo.cpuCores >= 8) return 10000;
    if (deviceInfo.cpuCores >= 4) return 5000;
    return 2000;
  }

  private detectSupportedCodecs(deviceInfo: any): string[] {
    const codecs = ['h264'];
    
    if (deviceInfo.year >= 2020) {
      codecs.push('h265');
    }
    
    if (deviceInfo.browser === 'chrome') {
      codecs.push('vp9');
    }
    
    return codecs;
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

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3016;
    
    this.app.listen(port, () => {
      this.logger.info(`Video Quality Optimization Service started on port ${port}`, {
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

export default VideoQualityOptimizationService;
