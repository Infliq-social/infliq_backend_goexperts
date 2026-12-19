import express from 'express';
import { authenticateToken } from '../../shared/auth';
import { requirePermission, Permission } from '../../shared/rbac';
import { EncryptionService } from '../../shared/encryption';
import { GDPRComplianceService } from '../../shared/gdpr';
import { RealtimeService } from '../../shared/realtime';
import { SecurityMonitoringService } from '../../shared/security-monitoring';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';

// Map Feed interfaces
interface MapPost {
  id: string;
  userId: string;
  userName: string;
  userAvatar: string;
  isVerified: boolean;
  content: string;
  mediaUrl?: string;
  mediaType: 'image' | 'video' | 'none';
  location: {
    latitude: number;
    longitude: number;
    address: string;
    city: string;
    country: string;
    accuracy?: number;
  };
  category: 'entertainment' | 'business' | 'politics' | 'technology' | 'lifestyle' | 'sports' | 'news' | 'other';
  tags: string[];
  likesCount: number;
  commentsCount: number;
  sharesCount: number;
  viewsCount: number;
  createdAt: string;
  updatedAt: string;
  isActive: boolean;
  encryptedContent?: string;
  privacyLevel: 'public' | 'friends' | 'followers' | 'private';
}

interface FollowRegion {
  id: string;
  userId: string;
  regionName: string;
  regionType: 'city' | 'state' | 'country' | 'continent';
  coordinates: {
    latitude: number;
    longitude: number;
    radius: number; // in kilometers
  };
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface GlobalPulseData {
  id: string;
  location: {
    latitude: number;
    longitude: number;
    city: string;
    country: string;
  };
  trendingTopics: string[];
  activeUsers: number;
  postsCount: number;
  engagementScore: number;
  timestamp: string;
}

interface TreeLocation {
  id: string;
  location: {
    latitude: number;
    longitude: number;
    city: string;
    country: string;
  };
  treesPlanted: number;
  type: string;
  status: 'Growing' | 'Mature' | 'Planted';
  plantedBy: string[];
  lastUpdated: string;
}

class MapFeedService {
  private app: express.Application;
  private encryptionService: EncryptionService;
  private gdprService: GDPRComplianceService;
  private realtimeService: RealtimeService;
  private securityMonitoring: SecurityMonitoringService;

  constructor() {
    this.app = express();
    this.encryptionService = new EncryptionService();
    this.gdprService = new GDPRComplianceService();
    this.realtimeService = new RealtimeService();
    this.securityMonitoring = new SecurityMonitoringService();
    
    this.setupMiddleware();
    this.setupRoutes();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    
    // Security middleware
    this.app.use(this.securityMonitoring.threatDetectionMiddleware());
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Map Feed Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Map feed routes
    this.app.get('/map-feed', authenticateToken, this.getMapFeed.bind(this));
    this.app.post('/map-feed/posts', authenticateToken, this.createMapPost.bind(this));
    this.app.get('/map-feed/posts/:postId', authenticateToken, this.getMapPost.bind(this));
    this.app.put('/map-feed/posts/:postId', authenticateToken, this.updateMapPost.bind(this));
    this.app.delete('/map-feed/posts/:postId', authenticateToken, this.deleteMapPost.bind(this));

    // Follow regions routes
    this.app.get('/follow-regions', authenticateToken, this.getFollowRegions.bind(this));
    this.app.post('/follow-regions', authenticateToken, this.createFollowRegion.bind(this));
    this.app.put('/follow-regions/:regionId', authenticateToken, this.updateFollowRegion.bind(this));
    this.app.delete('/follow-regions/:regionId', authenticateToken, this.deleteFollowRegion.bind(this));
    this.app.get('/follow-regions/posts', authenticateToken, this.getFollowRegionPosts.bind(this));

    // Global pulse routes
    this.app.get('/global-pulse', authenticateToken, this.getGlobalPulse.bind(this));
    this.app.get('/global-pulse/trending', authenticateToken, this.getTrendingTopics.bind(this));
    this.app.get('/global-pulse/hotspots', authenticateToken, this.getTrendingHotspots.bind(this));

    // Plant tree routes
    this.app.get('/plant-tree/locations', authenticateToken, this.getTreeLocations.bind(this));
    this.app.post('/plant-tree/plant', authenticateToken, this.plantTree.bind(this));
    this.app.get('/plant-tree/stats', authenticateToken, this.getTreeStats.bind(this));
    this.app.get('/plant-tree/user-contributions', authenticateToken, this.getUserTreeContributions.bind(this));

    // Location-based search routes
    this.app.get('/search/nearby', authenticateToken, this.searchNearby.bind(this));
    this.app.get('/search/location/:locationId', authenticateToken, this.searchByLocation.bind(this));
    this.app.get('/search/trending/:location', authenticateToken, this.getTrendingInLocation.bind(this));

    // Analytics routes
    this.app.get('/analytics/map-usage', authenticateToken, this.getMapUsageAnalytics.bind(this));
    this.app.get('/analytics/global-pulse', authenticateToken, this.getGlobalPulseAnalytics.bind(this));
    this.app.get('/analytics/tree-impact', authenticateToken, this.getTreeImpactAnalytics.bind(this));
  }

  // Get map feed with location-based posts
  private async getMapFeed(req: Request, res: Response): Promise<void> {
    try {
      const { 
        latitude, 
        longitude, 
        radius = 50, 
        category, 
        page = 1, 
        limit = 20,
        timeRange = '24h'
      } = req.query;
      const userId = req.user?.id;

      if (!latitude || !longitude) {
        return res.status(400).json({
          success: false,
          error: 'Latitude and longitude are required',
          code: 'MISSING_COORDINATES'
        });
      }

      // Get user's follow regions
      const followRegions = await this.getUserFollowRegions(userId);

      // Build query for location-based posts
      let query = this.db('map_posts')
        .select('mp.*', 'u.name as user_name', 'u.avatar as user_avatar', 'u.is_verified')
        .from('map_posts as mp')
        .join('users as u', 'mp.user_id', 'u.id')
        .where('mp.is_active', true)
        .where('mp.privacy_level', 'public');

      // Apply location filter
      query = query.whereRaw(`
        ST_DWithin(
          ST_Point(mp.longitude, mp.latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius]);

      // Apply category filter
      if (category && category !== 'all') {
        query = query.where('mp.category', category);
      }

      // Apply time range filter
      const timeRanges = {
        '1h': 1,
        '24h': 24,
        '7d': 168,
        '30d': 720
      };
      const hoursBack = timeRanges[timeRange as string] || 24;
      query = query.where('mp.created_at', '>=', new Date(Date.now() - hoursBack * 60 * 60 * 1000));

      // Apply sorting by engagement and recency
      query = query.orderByRaw(`
        (mp.likes_count * 1 + mp.comments_count * 2 + mp.shares_count * 3 + mp.views_count * 0.1) * 
        EXP(-EXTRACT(EPOCH FROM (NOW() - mp.created_at)) / 3600 * 0.1) DESC
      `);

      // Apply pagination
      const offset = (Number(page) - 1) * Number(limit);
      query = query.limit(Number(limit)).offset(offset);

      const posts = await query;

      // Decrypt and process posts
      const processedPosts = posts.map(post => ({
        ...post,
        content: this.encryptionService.decrypt(post.content),
        location: {
          latitude: post.latitude,
          longitude: post.longitude,
          address: post.address,
          city: post.city,
          country: post.country,
          accuracy: post.accuracy
        }
      }));

      // Get global pulse data for the area
      const globalPulseData = await this.getGlobalPulseForLocation(
        Number(latitude), 
        Number(longitude), 
        Number(radius)
      );

      res.json({
        success: true,
        data: {
          posts: processedPosts,
          globalPulse: globalPulseData,
          followRegions: followRegions,
          pagination: {
            page: Number(page),
            limit: Number(limit),
            total: await this.getTotalMapPostsCount(latitude, longitude, radius, category, timeRange)
          }
        }
      });

    } catch (error) {
      console.error('Error getting map feed:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch map feed',
        code: 'MAP_FEED_ERROR'
      });
    }
  }

  // Create map post
  private async createMapPost(req: Request, res: Response): Promise<void> {
    try {
      const {
        content,
        mediaUrl,
        mediaType = 'none',
        latitude,
        longitude,
        address,
        city,
        country,
        accuracy,
        category,
        tags,
        privacyLevel = 'public'
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!content || !latitude || !longitude) {
        return res.status(400).json({
          success: false,
          error: 'Content and location coordinates are required',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Validate location accuracy
      if (accuracy && accuracy > 1000) { // More than 1km accuracy
        return res.status(400).json({
          success: false,
          error: 'Location accuracy is too low',
          code: 'LOW_LOCATION_ACCURACY'
        });
      }

      // Encrypt content
      const encryptedContent = this.encryptionService.encrypt(content);

      // Create map post
      const postId = uuidv4();
      const post = {
        id: postId,
        user_id: userId,
        content: encryptedContent,
        media_url: mediaUrl,
        media_type: mediaType,
        latitude: Number(latitude),
        longitude: Number(longitude),
        address: address || '',
        city: city || '',
        country: country || '',
        accuracy: accuracy || null,
        category: category || 'other',
        tags: JSON.stringify(tags || []),
        privacy_level: privacyLevel,
        likes_count: 0,
        comments_count: 0,
        shares_count: 0,
        views_count: 0,
        created_at: new Date(),
        updated_at: new Date(),
        is_active: true
      };

      await this.db('map_posts').insert(post);

      // Update user's location activity
      await this.updateUserLocationActivity(userId, latitude, longitude, city, country);

      // Send real-time notification to nearby users
      await this.notifyNearbyUsers(latitude, longitude, {
        type: 'new_map_post',
        message: `${req.user?.name} shared something nearby`,
        data: { postId, userId, category, city }
      });

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'map_post_created', {
        postId,
        location: { latitude, longitude, city, country },
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Map post created successfully',
        data: {
          postId,
          content,
          location: { latitude, longitude, city, country },
          category,
          createdAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating map post:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create map post',
        code: 'CREATE_MAP_POST_ERROR'
      });
    }
  }

  // Create follow region
  private async createFollowRegion(req: Request, res: Response): Promise<void> {
    try {
      const {
        regionName,
        regionType,
        latitude,
        longitude,
        radius = 25
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!regionName || !regionType || !latitude || !longitude) {
        return res.status(400).json({
          success: false,
          error: 'Region name, type, and coordinates are required',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Check if user already follows this region
      const existingRegion = await this.db('follow_regions')
        .where('user_id', userId)
        .where('region_name', regionName)
        .where('is_active', true)
        .first();

      if (existingRegion) {
        return res.status(400).json({
          success: false,
          error: 'Already following this region',
          code: 'ALREADY_FOLLOWING'
        });
      }

      // Create follow region
      const regionId = uuidv4();
      const region = {
        id: regionId,
        user_id: userId,
        region_name: regionName,
        region_type: regionType,
        latitude: Number(latitude),
        longitude: Number(longitude),
        radius: Number(radius),
        is_active: true,
        created_at: new Date(),
        updated_at: new Date()
      };

      await this.db('follow_regions').insert(region);

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'region_followed', {
        regionId,
        regionName,
        regionType,
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Successfully following region',
        data: {
          regionId,
          regionName,
          regionType,
          coordinates: { latitude, longitude, radius },
          createdAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating follow region:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to follow region',
        code: 'FOLLOW_REGION_ERROR'
      });
    }
  }

  // Get global pulse data
  private async getGlobalPulse(req: Request, res: Response): Promise<void> {
    try {
      const { latitude, longitude, radius = 100 } = req.query;

      const globalPulseData = await this.getGlobalPulseForLocation(
        Number(latitude), 
        Number(longitude), 
        Number(radius)
      );

      res.json({
        success: true,
        data: globalPulseData
      });

    } catch (error) {
      console.error('Error getting global pulse:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch global pulse data',
        code: 'GLOBAL_PULSE_ERROR'
      });
    }
  }

  // Plant tree
  private async plantTree(req: Request, res: Response): Promise<void> {
    try {
      const {
        latitude,
        longitude,
        treeType,
        city,
        country,
        dedication
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!latitude || !longitude || !treeType) {
        return res.status(400).json({
          success: false,
          error: 'Location coordinates and tree type are required',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Create tree planting record
      const treeId = uuidv4();
      const treeRecord = {
        id: treeId,
        user_id: userId,
        latitude: Number(latitude),
        longitude: Number(longitude),
        tree_type: treeType,
        city: city || '',
        country: country || '',
        dedication: dedication || '',
        planted_at: new Date(),
        status: 'Planted'
      };

      await this.db('tree_plantings').insert(treeRecord);

      // Update tree location stats
      await this.updateTreeLocationStats(latitude, longitude, city, country);

      // Update global tree count
      await this.incrementGlobalTreeCount();

      // Send notification to environmental group
      await this.notifyEnvironmentalGroup({
        type: 'tree_planted',
        message: `${req.user?.name} planted a ${treeType} tree`,
        data: { treeId, userId, treeType, location: { city, country } }
      });

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'tree_planted', {
        treeId,
        treeType,
        location: { latitude, longitude, city, country },
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Tree planted successfully',
        data: {
          treeId,
          treeType,
          location: { latitude, longitude, city, country },
          plantedAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error planting tree:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to plant tree',
        code: 'PLANT_TREE_ERROR'
      });
    }
  }

  // Helper methods
  private async getUserFollowRegions(userId: string): Promise<FollowRegion[]> {
    const regions = await this.db('follow_regions')
      .where('user_id', userId)
      .where('is_active', true)
      .select('*');

    return regions.map(region => ({
      id: region.id,
      userId: region.user_id,
      regionName: region.region_name,
      regionType: region.region_type,
      coordinates: {
        latitude: region.latitude,
        longitude: region.longitude,
        radius: region.radius
      },
      isActive: region.is_active,
      createdAt: region.created_at,
      updatedAt: region.updated_at
    }));
  }

  private async getGlobalPulseForLocation(latitude: number, longitude: number, radius: number): Promise<GlobalPulseData> {
    // Get trending topics in the area
    const trendingTopics = await this.db('map_posts')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius])
      .where('created_at', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .select('tags')
      .then(posts => {
        const allTags = posts.flatMap(post => JSON.parse(post.tags || '[]'));
        const tagCounts = allTags.reduce((acc, tag) => {
          acc[tag] = (acc[tag] || 0) + 1;
          return acc;
        }, {});
        return Object.entries(tagCounts)
          .sort(([,a], [,b]) => b - a)
          .slice(0, 10)
          .map(([tag]) => tag);
      });

    // Get active users count
    const activeUsers = await this.db('map_posts')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius])
      .where('created_at', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .countDistinct('user_id as count')
      .first();

    // Get posts count
    const postsCount = await this.db('map_posts')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius])
      .where('created_at', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .count('* as count')
      .first();

    // Calculate engagement score
    const engagementData = await this.db('map_posts')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius])
      .where('created_at', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .select(this.db.raw('SUM(likes_count + comments_count + shares_count) as total_engagement'))
      .first();

    return {
      id: uuidv4(),
      location: { latitude, longitude, city: '', country: '' },
      trendingTopics,
      activeUsers: activeUsers.count,
      postsCount: postsCount.count,
      engagementScore: engagementData.total_engagement || 0,
      timestamp: new Date().toISOString()
    };
  }

  private async updateUserLocationActivity(userId: string, latitude: number, longitude: number, city: string, country: string): Promise<void> {
    await this.db('user_location_activity')
      .insert({
        user_id: userId,
        latitude,
        longitude,
        city,
        country,
        activity_at: new Date()
      })
      .onConflict(['user_id', 'activity_at'])
      .merge();
  }

  private async updateTreeLocationStats(latitude: number, longitude: number, city: string, country: string): Promise<void> {
    const existing = await this.db('tree_locations')
      .where('latitude', latitude)
      .where('longitude', longitude)
      .first();

    if (existing) {
      await this.db('tree_locations')
        .where('id', existing.id)
        .increment('trees_planted', 1);
    } else {
      await this.db('tree_locations').insert({
        id: uuidv4(),
        latitude,
        longitude,
        city,
        country,
        trees_planted: 1,
        type: 'Mixed',
        status: 'Growing',
        last_updated: new Date()
      });
    }
  }

  private async incrementGlobalTreeCount(): Promise<void> {
    await this.db('global_stats')
      .where('stat_name', 'total_trees_planted')
      .increment('stat_value', 1);
  }

  private async getTotalMapPostsCount(latitude: string, longitude: string, radius: string, category?: string, timeRange?: string): Promise<number> {
    let query = this.db('map_posts')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          ? * 1000
        )
      `, [longitude, latitude, radius])
      .where('is_active', true)
      .where('privacy_level', 'public');

    if (category && category !== 'all') {
      query = query.where('category', category);
    }

    if (timeRange) {
      const timeRanges = {
        '1h': 1,
        '24h': 24,
        '7d': 168,
        '30d': 720
      };
      const hoursBack = timeRanges[timeRange] || 24;
      query = query.where('created_at', '>=', new Date(Date.now() - hoursBack * 60 * 60 * 1000));
    }

    const result = await query.count('* as count').first();
    return result.count;
  }

  private async notifyNearbyUsers(latitude: number, longitude: number, notification: any): Promise<void> {
    // Get users within 10km radius
    const nearbyUsers = await this.db('user_location_activity')
      .whereRaw(`
        ST_DWithin(
          ST_Point(longitude, latitude)::geography,
          ST_Point(?, ?)::geography,
          10000
        )
      `, [longitude, latitude])
      .where('activity_at', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .select('user_id');

    for (const user of nearbyUsers) {
      await this.realtimeService.sendNotification({
        id: uuidv4(),
        userId: user.user_id,
        type: 'nearby_activity',
        title: 'Nearby Activity',
        message: notification.message,
        data: notification.data,
        timestamp: new Date(),
        read: false
      });
    }
  }

  private async notifyEnvironmentalGroup(notification: any): Promise<void> {
    await this.realtimeService.sendGroupNotification('environment', notification);
  }

  public getApp(): express.Application {
    return this.app;
  }
}

export default MapFeedService;
