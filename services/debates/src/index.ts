import express from 'express';
import { authenticateToken } from '../../shared/auth';
import { requirePermission, Permission } from '../../shared/rbac';
import { EncryptionService } from '../../shared/encryption';
import { GDPRComplianceService } from '../../shared/gdpr';
import { RealtimeService } from '../../shared/realtime';
import { SecurityMonitoringService } from '../../shared/security-monitoring';
import { createDatabaseConnection } from '../../shared/database';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';

// Debate interfaces
interface FliqDebate {
  id: string;
  title: string;
  description: string;
  topic: string;
  category: 'politics' | 'technology' | 'society' | 'environment' | 'health' | 'education' | 'economy' | 'culture' | 'sports' | 'entertainment';
  stanceA: {
    title: string;
    description: string;
    supporters: number;
    arguments: DebateArgument[];
  };
  stanceB: {
    title: string;
    description: string;
    supporters: number;
    arguments: DebateArgument[];
  };
  creatorId: string;
  creatorName: string;
  creatorAvatar: string;
  isVerified: boolean;
  status: 'draft' | 'active' | 'paused' | 'completed' | 'cancelled';
  duration: number; // in minutes
  startTime?: string;
  endTime?: string;
  maxParticipants: number;
  currentParticipants: number;
  rules: string[];
  tags: string[];
  viewsCount: number;
  likesCount: number;
  sharesCount: number;
  commentsCount: number;
  createdAt: string;
  updatedAt: string;
  isActive: boolean;
  isFeatured: boolean;
  isModerated: boolean;
  moderatorId?: string;
  liveViewers: number;
  recordingUrl?: string;
  thumbnailUrl?: string;
}

interface DebateArgument {
  id: string;
  debateId: string;
  stance: 'A' | 'B';
  userId: string;
  userName: string;
  userAvatar: string;
  content: string;
  evidence: string[];
  sources: string[];
  likesCount: number;
  dislikesCount: number;
  repliesCount: number;
  createdAt: string;
  updatedAt: string;
  isVerified: boolean;
  encryptedContent?: string;
}

interface DebateParticipant {
  id: string;
  debateId: string;
  userId: string;
  userName: string;
  userAvatar: string;
  stance: 'A' | 'B' | 'neutral';
  joinedAt: string;
  lastActivity: string;
  isActive: boolean;
  isModerator: boolean;
  points: number;
  argumentsCount: number;
  likesReceived: number;
}

interface DebateComment {
  id: string;
  debateId: string;
  userId: string;
  userName: string;
  userAvatar: string;
  content: string;
  parentId?: string;
  likesCount: number;
  repliesCount: number;
  createdAt: string;
  updatedAt: string;
  isVerified: boolean;
  encryptedContent?: string;
}

interface DebatePoll {
  id: string;
  debateId: string;
  question: string;
  options: {
    id: string;
    text: string;
    votes: number;
  }[];
  totalVotes: number;
  createdAt: string;
  expiresAt: string;
  isActive: boolean;
}

class FliqDebatesService {
  private app: express.Application;
  private encryptionService: EncryptionService;
  private gdprService: GDPRComplianceService;
  private realtimeService: RealtimeService;
  private securityMonitoring: SecurityMonitoringService;
  private db: any;

  constructor() {
    this.app = express();
    this.encryptionService = new EncryptionService();
    this.gdprService = new GDPRComplianceService();
    this.realtimeService = new RealtimeService();
    this.securityMonitoring = new SecurityMonitoringService();
    
    // Initialize database connection
    this.db = createDatabaseConnection({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'infliq',
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      ssl: process.env.DB_SSL === 'true',
    });
    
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
        service: 'Fliq Debates Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Debate CRUD routes
    this.app.get('/debates', authenticateToken, this.getDebates.bind(this));
    this.app.get('/debates/:debateId', authenticateToken, this.getDebate.bind(this));
    this.app.post('/debates', authenticateToken, this.createDebate.bind(this));
    this.app.put('/debates/:debateId', authenticateToken, this.updateDebate.bind(this));
    this.app.delete('/debates/:debateId', authenticateToken, this.deleteDebate.bind(this));

    // Debate participation routes
    this.app.post('/debates/:debateId/join', authenticateToken, this.joinDebate.bind(this));
    this.app.delete('/debates/:debateId/leave', authenticateToken, this.leaveDebate.bind(this));
    this.app.post('/debates/:debateId/vote', authenticateToken, this.voteInDebate.bind(this));
    this.app.get('/debates/:debateId/participants', authenticateToken, this.getDebateParticipants.bind(this));

    // Arguments routes
    this.app.get('/debates/:debateId/arguments', authenticateToken, this.getArguments.bind(this));
    this.app.post('/debates/:debateId/arguments', authenticateToken, this.createArgument.bind(this));
    this.app.put('/debates/:debateId/arguments/:argumentId', authenticateToken, this.updateArgument.bind(this));
    this.app.delete('/debates/:debateId/arguments/:argumentId', authenticateToken, this.deleteArgument.bind(this));
    this.app.post('/debates/:debateId/arguments/:argumentId/like', authenticateToken, this.likeArgument.bind(this));
    this.app.post('/debates/:debateId/arguments/:argumentId/dislike', authenticateToken, this.dislikeArgument.bind(this));

    // Comments routes
    this.app.get('/debates/:debateId/comments', authenticateToken, this.getComments.bind(this));
    this.app.post('/debates/:debateId/comments', authenticateToken, this.createComment.bind(this));
    this.app.put('/debates/:debateId/comments/:commentId', authenticateToken, this.updateComment.bind(this));
    this.app.delete('/debates/:debateId/comments/:commentId', authenticateToken, this.deleteComment.bind(this));

    // Live debate routes
    this.app.post('/debates/:debateId/start', authenticateToken, this.startDebate.bind(this));
    this.app.post('/debates/:debateId/pause', authenticateToken, this.pauseDebate.bind(this));
    this.app.post('/debates/:debateId/resume', authenticateToken, this.resumeDebate.bind(this));
    this.app.post('/debates/:debateId/end', authenticateToken, this.endDebate.bind(this));
    this.app.get('/debates/:debateId/live-status', authenticateToken, this.getLiveStatus.bind(this));

    // Polls routes
    this.app.get('/debates/:debateId/polls', authenticateToken, this.getPolls.bind(this));
    this.app.post('/debates/:debateId/polls', authenticateToken, this.createPoll.bind(this));
    this.app.post('/debates/:debateId/polls/:pollId/vote', authenticateToken, this.voteInPoll.bind(this));

    // Search and filtering routes
    this.app.get('/debates/search', authenticateToken, this.searchDebates.bind(this));
    this.app.get('/debates/trending', authenticateToken, this.getTrendingDebates.bind(this));
    this.app.get('/debates/category/:category', authenticateToken, this.getDebatesByCategory.bind(this));
    this.app.get('/debates/status/:status', authenticateToken, this.getDebatesByStatus.bind(this));

    // Analytics routes
    this.app.get('/debates/:debateId/analytics', authenticateToken, this.getDebateAnalytics.bind(this));
    this.app.get('/debates/creator/:creatorId', authenticateToken, this.getCreatorDebates.bind(this));

    // Moderation routes
    this.app.post('/debates/:debateId/moderate', authenticateToken, requirePermission(Permission.POST_MODERATE), this.moderateDebate.bind(this));
    this.app.post('/debates/:debateId/feature', authenticateToken, requirePermission(Permission.POST_MODERATE), this.featureDebate.bind(this));
  }

  // Get all debates with filtering
  private async getDebates(req: Request, res: Response): Promise<void> {
    try {
      const { 
        category, 
        status, 
        sortBy = 'trending',
        page = 1, 
        limit = 20,
        search 
      } = req.query;
      const userId = req.user?.id;

      // Build query
      let query = this.db('fliq_debates')
        .select('fd.*', 'u.name as creator_name', 'u.avatar as creator_avatar', 'u.is_verified as creator_verified')
        .from('fliq_debates as fd')
        .join('users as u', 'fd.creator_id', 'u.id')
        .where('fd.is_active', true);

      // Apply filters
      if (category) {
        query = query.where('fd.category', category);
      }

      if (status) {
        query = query.where('fd.status', status);
      }

      if (search) {
        query = query.where(function() {
          this.where('fd.title', 'ilike', `%${search}%`)
            .orWhere('fd.description', 'ilike', `%${search}%`)
            .orWhere('fd.topic', 'ilike', `%${search}%`);
        });
      }

      // Apply sorting
      switch (sortBy) {
        case 'trending':
          query = query.orderBy('fd.likes_count', 'desc');
          break;
        case 'newest':
          query = query.orderBy('fd.created_at', 'desc');
          break;
        case 'most_viewed':
          query = query.orderBy('fd.views_count', 'desc');
          break;
        case 'most_participants':
          query = query.orderBy('fd.current_participants', 'desc');
          break;
        case 'live':
          query = query.where('fd.status', 'active').orderBy('fd.live_viewers', 'desc');
          break;
        default:
          query = query.orderBy('fd.likes_count', 'desc');
      }

      // Apply pagination
      const offset = (Number(page) - 1) * Number(limit);
      query = query.limit(Number(limit)).offset(offset);

      const debates = await query;

      // Add user participation data
      const debatesWithParticipation = await Promise.all(
        debates.map(async (debate) => {
          const participation = await this.getUserParticipation(userId, debate.id);
          
          return {
            ...debate,
            userParticipation: participation,
            // Decrypt sensitive content
            title: this.encryptionService.decrypt(debate.title),
            description: this.encryptionService.decrypt(debate.description),
            stanceA: {
              ...debate.stance_a,
              title: this.encryptionService.decrypt(debate.stance_a.title),
              description: this.encryptionService.decrypt(debate.stance_a.description)
            },
            stanceB: {
              ...debate.stance_b,
              title: this.encryptionService.decrypt(debate.stance_b.title),
              description: this.encryptionService.decrypt(debate.stance_b.description)
            }
          };
        })
      );

      res.json({
        success: true,
        data: debatesWithParticipation,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total: await this.getTotalDebatesCount(category, status, search)
        }
      });

    } catch (error) {
      console.error('Error getting debates:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch debates',
        code: 'DEBATES_FETCH_ERROR'
      });
    }
  }

  // Create new debate
  private async createDebate(req: Request, res: Response): Promise<void> {
    try {
      const {
        title,
        description,
        topic,
        category,
        stanceA,
        stanceB,
        duration,
        maxParticipants,
        rules,
        tags
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!title || !description || !topic || !category || !stanceA || !stanceB) {
        return res.status(400).json({
          success: false,
          error: 'Missing required fields',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Check if user is verified (required for debates)
      if (!req.user?.isVerified) {
        return res.status(403).json({
          success: false,
          error: 'Only verified users can create debates',
          code: 'VERIFICATION_REQUIRED'
        });
      }

      // Encrypt sensitive content
      const encryptedTitle = this.encryptionService.encrypt(title);
      const encryptedDescription = this.encryptionService.encrypt(description);
      const encryptedStanceA = {
        ...stanceA,
        title: this.encryptionService.encrypt(stanceA.title),
        description: this.encryptionService.encrypt(stanceA.description)
      };
      const encryptedStanceB = {
        ...stanceB,
        title: this.encryptionService.encrypt(stanceB.title),
        description: this.encryptionService.encrypt(stanceB.description)
      };

      // Create debate
      const debateId = uuidv4();
      const debate = {
        id: debateId,
        title: encryptedTitle,
        description: encryptedDescription,
        topic: this.encryptionService.encrypt(topic),
        category,
        stance_a: JSON.stringify(encryptedStanceA),
        stance_b: JSON.stringify(encryptedStanceB),
        creator_id: userId,
        status: 'draft',
        duration: duration || 60,
        max_participants: maxParticipants || 100,
        rules: JSON.stringify(rules || []),
        tags: JSON.stringify(tags || []),
        views_count: 0,
        likes_count: 0,
        shares_count: 0,
        comments_count: 0,
        current_participants: 0,
        live_viewers: 0,
        created_at: new Date(),
        updated_at: new Date(),
        is_active: true,
        is_featured: false,
        is_moderated: false
      };

      await this.db('fliq_debates').insert(debate);

      // Send notification to debate group members
      await this.notifyDebateGroup({
        type: 'new_debate',
        message: `${req.user?.name} created a new debate: ${title}`,
        data: { debateId, creatorId: userId, category, topic }
      });

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'debate_created', {
        debateId,
        category,
        topic,
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Debate created successfully',
        data: {
          debateId,
          title,
          topic,
          category,
          status: 'draft',
          createdAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating debate:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create debate',
        code: 'CREATE_DEBATE_ERROR'
      });
    }
  }

  // Join debate
  private async joinDebate(req: Request, res: Response): Promise<void> {
    try {
      const { debateId } = req.params;
      const { stance } = req.body;
      const userId = req.user?.id;

      // Check if debate exists and is active
      const debate = await this.db('fliq_debates')
        .where('id', debateId)
        .where('is_active', true)
        .first();

      if (!debate) {
        return res.status(404).json({
          success: false,
          error: 'Debate not found',
          code: 'DEBATE_NOT_FOUND'
        });
      }

      if (debate.status !== 'active') {
        return res.status(400).json({
          success: false,
          error: 'Debate is not currently active',
          code: 'DEBATE_NOT_ACTIVE'
        });
      }

      // Check if user is already a participant
      const existingParticipant = await this.db('debate_participants')
        .where('debate_id', debateId)
        .where('user_id', userId)
        .first();

      if (existingParticipant) {
        return res.status(400).json({
          success: false,
          error: 'Already participating in this debate',
          code: 'ALREADY_PARTICIPATING'
        });
      }

      // Check if debate is full
      if (debate.current_participants >= debate.max_participants) {
        return res.status(400).json({
          success: false,
          error: 'Debate is at maximum capacity',
          code: 'DEBATE_FULL'
        });
      }

      // Add participant
      const participantId = uuidv4();
      const participant = {
        id: participantId,
        debate_id: debateId,
        user_id: userId,
        stance: stance || 'neutral',
        joined_at: new Date(),
        last_activity: new Date(),
        is_active: true,
        is_moderator: false,
        points: 0,
        arguments_count: 0,
        likes_received: 0
      };

      await this.db('debate_participants').insert(participant);

      // Update participant count
      await this.db('fliq_debates')
        .where('id', debateId)
        .increment('current_participants', 1);

      // Update stance supporter count
      if (stance === 'A') {
        await this.db('fliq_debates')
          .where('id', debateId)
          .increment('stance_a_supporters', 1);
      } else if (stance === 'B') {
        await this.db('fliq_debates')
          .where('id', debateId)
          .increment('stance_b_supporters', 1);
      }

      // Send real-time notification
      await this.realtimeService.sendDebateNotification(debateId, {
        type: 'participant_joined',
        message: `${req.user?.name} joined the debate`,
        data: { participantId, userId, stance }
      });

      res.json({
        success: true,
        message: 'Successfully joined debate',
        data: {
          participantId,
          stance,
          joinedAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error joining debate:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to join debate',
        code: 'JOIN_DEBATE_ERROR'
      });
    }
  }

  // Create argument
  private async createArgument(req: Request, res: Response): Promise<void> {
    try {
      const { debateId } = req.params;
      const { stance, content, evidence, sources } = req.body;
      const userId = req.user?.id;

      // Check if user is a participant
      const participant = await this.db('debate_participants')
        .where('debate_id', debateId)
        .where('user_id', userId)
        .where('is_active', true)
        .first();

      if (!participant) {
        return res.status(403).json({
          success: false,
          error: 'Must be a participant to create arguments',
          code: 'NOT_PARTICIPANT'
        });
      }

      // Check if stance matches participant's stance
      if (participant.stance !== stance && participant.stance !== 'neutral') {
        return res.status(400).json({
          success: false,
          error: 'Argument stance must match your participation stance',
          code: 'STANCE_MISMATCH'
        });
      }

      // Encrypt argument content
      const encryptedContent = this.encryptionService.encrypt(content);
      const encryptedEvidence = evidence.map(e => this.encryptionService.encrypt(e));

      // Create argument
      const argumentId = uuidv4();
      const argument = {
        id: argumentId,
        debate_id: debateId,
        stance,
        user_id: userId,
        content: encryptedContent,
        evidence: JSON.stringify(encryptedEvidence),
        sources: JSON.stringify(sources || []),
        likes_count: 0,
        dislikes_count: 0,
        replies_count: 0,
        created_at: new Date(),
        updated_at: new Date(),
        is_verified: req.user?.isVerified || false
      };

      await this.db('debate_arguments').insert(argument);

      // Update participant's argument count
      await this.db('debate_participants')
        .where('id', participant.id)
        .increment('arguments_count', 1);

      // Send real-time notification
      await this.realtimeService.sendDebateNotification(debateId, {
        type: 'new_argument',
        message: `${req.user?.name} added a new argument`,
        data: { argumentId, userId, stance, content }
      });

      res.status(201).json({
        success: true,
        message: 'Argument created successfully',
        data: {
          argumentId,
          stance,
          content,
          timestamp: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating argument:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create argument',
        code: 'CREATE_ARGUMENT_ERROR'
      });
    }
  }

  // Start live debate
  private async startDebate(req: Request, res: Response): Promise<void> {
    try {
      const { debateId } = req.params;
      const userId = req.user?.id;

      // Check if user is the creator
      const debate = await this.db('fliq_debates')
        .where('id', debateId)
        .where('creator_id', userId)
        .first();

      if (!debate) {
        return res.status(404).json({
          success: false,
          error: 'Debate not found or not authorized',
          code: 'DEBATE_NOT_FOUND'
        });
      }

      if (debate.status !== 'draft') {
        return res.status(400).json({
          success: false,
          error: 'Debate is not in draft status',
          code: 'INVALID_STATUS'
        });
      }

      // Start the debate
      const startTime = new Date();
      const endTime = new Date(startTime.getTime() + (debate.duration * 60 * 1000));

      await this.db('fliq_debates')
        .where('id', debateId)
        .update({
          status: 'active',
          start_time: startTime,
          end_time: endTime,
          updated_at: new Date()
        });

      // Send notification to all participants
      await this.realtimeService.sendDebateNotification(debateId, {
        type: 'debate_started',
        message: 'The debate has started!',
        data: { debateId, startTime, endTime, duration: debate.duration }
      });

      // Set up auto-end timer
      setTimeout(async () => {
        await this.endDebate(req, res);
      }, debate.duration * 60 * 1000);

      res.json({
        success: true,
        message: 'Debate started successfully',
        data: {
          debateId,
          status: 'active',
          startTime,
          endTime,
          duration: debate.duration
        }
      });

    } catch (error) {
      console.error('Error starting debate:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to start debate',
        code: 'START_DEBATE_ERROR'
      });
    }
  }

  // Helper methods
  private async getUserParticipation(userId: string, debateId: string): Promise<any> {
    const participant = await this.db('debate_participants')
      .where('debate_id', debateId)
      .where('user_id', userId)
      .first();
    
    return participant ? {
      isParticipating: true,
      stance: participant.stance,
      joinedAt: participant.joined_at,
      points: participant.points,
      argumentsCount: participant.arguments_count
    } : {
      isParticipating: false
    };
  }

  private async getTotalDebatesCount(category?: string, status?: string, search?: string): Promise<number> {
    let query = this.db('fliq_debates').where('is_active', true);

    if (category) query = query.where('category', category);
    if (status) query = query.where('status', status);
    if (search) {
      query = query.where(function() {
        this.where('title', 'ilike', `%${search}%`)
          .orWhere('description', 'ilike', `%${search}%`);
      });
    }

    const result = await query.count('* as count').first();
    return result.count;
  }

  private async notifyDebateGroup(notification: any): Promise<void> {
    // Send notification to debate group members
    await this.realtimeService.sendGroupNotification('debates', notification);
  }

  public getApp(): express.Application {
    return this.app;
  }
}

export default FliqDebatesService;
