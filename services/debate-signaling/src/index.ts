import express from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { v4 as uuidv4 } from 'uuid';
import { 
  Logger, 
  RedisClient, 
  authenticateToken, 
  errorHandler, 
  requestLogger,
  CustomError,
  JWTUtil
} from '../../../shared/utils';
import { createDatabaseConnection } from '../../../shared/database';
import { ServiceConfig } from '../../../shared/types';

// Maximum speakers per debate
const MAX_SPEAKERS = 8;

interface DebateRoom {
  id: string;
  liveDebateId: string;
  speakers: Map<string, DebateSpeaker>;
  viewers: Set<string>; // Socket IDs of viewers
  createdAt: Date;
  isActive: boolean;
}

interface DebateSpeaker {
  id: string;
  userId: string;
  socketId: string;
  name: string;
  avatar?: string;
  isVerified: boolean;
  isAudioEnabled: boolean;
  isVideoEnabled: boolean;
  isMuted: boolean;
  raisedHandAt?: Date;
  connectionQuality: 'excellent' | 'good' | 'fair' | 'poor';
  joinedAt: Date;
}

class DebateSignalingService {
  private app: express.Application;
  private server: any;
  private io: SocketIOServer;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private rooms: Map<string, DebateRoom>;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.server = createServer(this.app);
    this.config = config;
    this.logger = Logger.getInstance('Debate-Signaling-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.rooms = new Map();

    this.setupMiddleware();
    this.setupSocketIO();
    this.setupRoutes();
    this.setupErrorHandling();
    this.setupCleanupTasks();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger);
  }

  private setupSocketIO(): void {
    // Setup Socket.IO with Redis adapter for scaling
    const pubClient = this.redis.getClient();
    const subClient = pubClient.duplicate();

    this.io = new SocketIOServer(this.server, {
      cors: {
        origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
        methods: ['GET', 'POST'],
        credentials: true
      },
      transports: ['websocket', 'polling'],
      pingTimeout: 60000,
      pingInterval: 25000,
    });

    // Use Redis adapter for horizontal scaling
    this.io.adapter(createAdapter(pubClient, subClient));

    // JWT authentication middleware for Socket.IO
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split(' ')[1];
        
        if (!token) {
          return next(new Error('Authentication token required'));
        }

        const decoded = await this.verifyJWT(token);
        (socket as any).userId = decoded.userId;
        (socket as any).user = decoded;
        next();
      } catch (error: any) {
        this.logger.error('Socket authentication failed', { error: error.message });
        next(new Error('Authentication failed'));
      }
    });

    this.setupSocketHandlers();
  }

  // Identity comes from the signed token; display name and verified status (which gates speaking)
  // come from the users table, never from token claims.
  private async verifyJWT(token: string): Promise<any> {
    const claims: any = JWTUtil.verifyToken(token);
    if (!claims?.userId || (claims.type && claims.type !== 'access')) {
      throw new CustomError('Invalid token', 401, 'INVALID_TOKEN');
    }
    const user = await this.db('users')
      .where({ id: claims.userId })
      .first('id', 'username', 'name', 'avatar', 'is_verified', 'account_status');
    if (!user || (user.account_status && user.account_status !== 'active')) {
      throw new CustomError('User not found or inactive', 401, 'USER_INACTIVE');
    }
    return {
      userId: user.id,
      name: user.name || user.username,
      avatar: user.avatar || undefined,
      isVerified: !!user.is_verified
    };
  }

  private setupSocketHandlers(): void {
    this.io.on('connection', (socket) => {
      const userId = (socket as any).userId;
      const user = (socket as any).user;

      this.logger.info('Socket connected', { socketId: socket.id, userId });

      // Join debate room (as viewer or speaker)
      socket.on('debate:join', async (data: { debateId: string; role: 'viewer' | 'speaker' }) => {
        try {
          const { debateId, role } = data;
          
          // Get or create room
          let room = this.rooms.get(debateId);
          if (!room) {
            // Load from database
            const liveDebate = await this.db('live_debates')
              .where('id', debateId)
              .where('status', 'active')
              .first();

            if (!liveDebate) {
              socket.emit('debate:error', { message: 'Debate not found or not active' });
              return;
            }

            room = {
              id: debateId,
              liveDebateId: liveDebate.id,
              speakers: new Map(),
              viewers: new Set(),
              createdAt: new Date(),
              isActive: true
            };
            this.rooms.set(debateId, room);
          }

          socket.join(`debate:${debateId}`);

          if (role === 'speaker') {
            await this.handleSpeakerJoin(socket, room, userId, user);
          } else {
            await this.handleViewerJoin(socket, room, userId, user);
          }

          // Send current room state
          socket.emit('debate:joined', {
            debateId,
            role,
            speakers: Array.from(room.speakers.values()),
            viewerCount: room.viewers.size
          });

        } catch (error: any) {
          this.logger.error('Error joining debate', { error: error.message });
          socket.emit('debate:error', { message: 'Failed to join debate' });
        }
      });

      // Leave debate room
      socket.on('debate:leave', async (data: { debateId: string }) => {
        try {
          const { debateId } = data;
          const room = this.rooms.get(debateId);
          
          if (room) {
            // Remove as speaker
            if (room.speakers.has(userId)) {
              await this.handleSpeakerLeave(socket, room, userId);
            }
            
            // Remove as viewer
            room.viewers.delete(socket.id);
            
            socket.leave(`debate:${debateId}`);
            
            // Update viewer count in database
            await this.updateViewerCount(debateId, room.viewers.size);
            
            // Broadcast updated viewer count
            this.io.to(`debate:${debateId}`).emit('debate:viewer-count', {
              count: room.viewers.size
            });
          }
        } catch (error: any) {
          this.logger.error('Error leaving debate', { error: error.message });
        }
      });

      // WebRTC signaling for speakers
      socket.on('debate:offer', (data: { debateId: string; targetUserId: string; offer: any }) => {
        const { debateId, targetUserId, offer } = data;
        const room = this.rooms.get(debateId);
        
        if (room && room.speakers.has(targetUserId)) {
          const targetSpeaker = room.speakers.get(targetUserId);
          if (targetSpeaker) {
            this.io.to(targetSpeaker.socketId).emit('debate:offer', {
              fromUserId: userId,
              offer
            });
          }
        }
      });

      socket.on('debate:answer', (data: { debateId: string; targetUserId: string; answer: any }) => {
        const { debateId, targetUserId, answer } = data;
        const room = this.rooms.get(debateId);
        
        if (room && room.speakers.has(targetUserId)) {
          const targetSpeaker = room.speakers.get(targetUserId);
          if (targetSpeaker) {
            this.io.to(targetSpeaker.socketId).emit('debate:answer', {
              fromUserId: userId,
              answer
            });
          }
        }
      });

      socket.on('debate:ice-candidate', (data: { debateId: string; targetUserId: string; candidate: any }) => {
        const { debateId, targetUserId, candidate } = data;
        const room = this.rooms.get(debateId);
        
        if (room && room.speakers.has(targetUserId)) {
          const targetSpeaker = room.speakers.get(targetUserId);
          if (targetSpeaker) {
            this.io.to(targetSpeaker.socketId).emit('debate:ice-candidate', {
              fromUserId: userId,
              candidate
            });
          }
        }
      });

      // Speaker controls
      socket.on('debate:speaker:mute', async (data: { debateId: string; muted: boolean }) => {
        const { debateId, muted } = data;
        const room = this.rooms.get(debateId);
        
        if (room && room.speakers.has(userId)) {
          const speaker = room.speakers.get(userId)!;
          speaker.isMuted = muted;
          
          // Update in database
          await this.db('debate_speakers')
            .where('live_debate_id', debateId)
            .where('user_id', userId)
            .update({ is_muted: muted, updated_at: new Date() });
          
          // Broadcast to all viewers and speakers
          this.io.to(`debate:${debateId}`).emit('debate:speaker:updated', {
            userId,
            isMuted: muted
          });
        }
      });

      socket.on('debate:speaker:toggle-video', async (data: { debateId: string; enabled: boolean }) => {
        const { debateId, enabled } = data;
        const room = this.rooms.get(debateId);
        
        if (room && room.speakers.has(userId)) {
          const speaker = room.speakers.get(userId)!;
          speaker.isVideoEnabled = enabled;
          
          // Update in database
          await this.db('debate_speakers')
            .where('live_debate_id', debateId)
            .where('user_id', userId)
            .update({ is_video_enabled: enabled, updated_at: new Date() });
          
          // Broadcast
          this.io.to(`debate:${debateId}`).emit('debate:speaker:updated', {
            userId,
            isVideoEnabled: enabled
          });
        }
      });

      socket.on('debate:speaker:raise-hand', async (data: { debateId: string }) => {
        const { debateId } = data;
        const room = this.rooms.get(debateId);
        
        if (room && !room.speakers.has(userId)) {
          // Viewer wants to become a speaker
          const raisedHandAt = new Date();
          
          // Notify creator/moderators
          this.io.to(`debate:${debateId}`).emit('debate:raise-hand', {
            userId,
            userName: user.name,
            raisedHandAt
          });
        }
      });

      // Viewer events (comments, polls, Q&A)
      socket.on('debate:comment', async (data: { debateId: string; content: string }) => {
        const { debateId, content } = data;
        
        // Rate limiting check
        const canComment = await this.checkCommentRateLimit(userId, debateId);
        if (!canComment) {
          socket.emit('debate:error', { message: 'Rate limit exceeded. Please wait before commenting again.' });
          return;
        }

        // Save comment to database
        const commentId = uuidv4();
        await this.db('debate_live_comments').insert({
          id: commentId,
          live_debate_id: debateId,
          user_id: userId,
          content,
          is_approved: true, // Auto-approve for now, can add moderation later
          created_at: new Date()
        });

        // Broadcast to all viewers
        this.io.to(`debate:${debateId}`).emit('debate:comment:new', {
          id: commentId,
          userId,
          userName: user.name,
          userAvatar: user.avatar,
          content,
          createdAt: new Date()
        });
      });

      socket.on('debate:poll:vote', async (data: { debateId: string; pollId: string; optionId: string }) => {
        const { debateId, pollId, optionId } = data;
        
        // Check if already voted
        const existingVote = await this.db('debate_poll_votes')
          .where('poll_id', pollId)
          .where('user_id', userId)
          .first();

        if (existingVote) {
          socket.emit('debate:error', { message: 'You have already voted' });
          return;
        }

        // Record vote
        await this.db('debate_poll_votes').insert({
          id: uuidv4(),
          poll_id: pollId,
          user_id: userId,
          option_id: optionId,
          created_at: new Date()
        });

        // Update poll
        const poll = await this.db('debate_live_polls').where('id', pollId).first();
        if (poll) {
          const options = JSON.parse(poll.options);
          const updatedOptions = options.map((opt: any) => {
            if (opt.id === optionId) {
              return { ...opt, votes: (opt.votes || 0) + 1 };
            }
            return opt;
          });
          const totalVotes = updatedOptions.reduce((sum: number, opt: any) => sum + (opt.votes || 0), 0);

          await this.db('debate_live_polls')
            .where('id', pollId)
            .update({
              options: JSON.stringify(updatedOptions),
              total_votes: totalVotes,
              updated_at: new Date()
            });

          // Broadcast updated poll
          this.io.to(`debate:${debateId}`).emit('debate:poll:updated', {
            pollId,
            options: updatedOptions,
            totalVotes
          });
        }
      });

      socket.on('debate:question:submit', async (data: { debateId: string; question: string }) => {
        const { debateId, question } = data;
        
        const questionId = uuidv4();
        await this.db('debate_questions').insert({
          id: questionId,
          live_debate_id: debateId,
          user_id: userId,
          question,
          status: 'pending',
          created_at: new Date()
        });

        // Notify moderators
        this.io.to(`debate:${debateId}`).emit('debate:question:new', {
          id: questionId,
          userId,
          userName: user.name,
          question,
          status: 'pending',
          createdAt: new Date()
        });
      });

      // Disconnect handler
      socket.on('disconnect', async () => {
        this.logger.info('Socket disconnected', { socketId: socket.id, userId });
        
        // Remove from all rooms
        for (const [debateId, room] of this.rooms.entries()) {
          if (room.speakers.has(userId)) {
            await this.handleSpeakerLeave(socket, room, userId);
          }
          room.viewers.delete(socket.id);
          
          // Update viewer count
          await this.updateViewerCount(debateId, room.viewers.size);
          
          this.io.to(`debate:${debateId}`).emit('debate:viewer-count', {
            count: room.viewers.size
          });
        }
      });
    });
  }

  private async handleSpeakerJoin(
    socket: any,
    room: DebateRoom,
    userId: string,
    user: any
  ): Promise<void> {
    // Check if user is verified
    if (!user.isVerified) {
      socket.emit('debate:error', { message: 'Only verified users can join as speakers' });
      return;
    }

    // Check speaker limit
    if (room.speakers.size >= MAX_SPEAKERS) {
      socket.emit('debate:error', { message: 'Maximum number of speakers reached' });
      return;
    }

    // Check if already a speaker
    if (room.speakers.has(userId)) {
      return;
    }

    // Add speaker
    const speaker: DebateSpeaker = {
      id: uuidv4(),
      userId,
      socketId: socket.id,
      name: user.name,
      avatar: user.avatar,
      isVerified: user.isVerified,
      isAudioEnabled: true,
      isVideoEnabled: false,
      isMuted: false,
      connectionQuality: 'good',
      joinedAt: new Date()
    };

    room.speakers.set(userId, speaker);

    // Save to database
    await this.db('debate_speakers').insert({
      id: speaker.id,
      live_debate_id: room.liveDebateId,
      user_id: userId,
      socket_id: socket.id,
      is_audio_enabled: true,
      is_video_enabled: false,
      is_muted: false,
      status: 'active',
      joined_at: new Date(),
      created_at: new Date()
    });

    // Update speaker count
    await this.db('live_debates')
      .where('id', room.liveDebateId)
      .update({
        current_speakers: room.speakers.size,
        updated_at: new Date()
      });

    // Broadcast new speaker to all
    this.io.to(`debate:${room.id}`).emit('debate:speaker:joined', {
      userId,
      name: user.name,
      avatar: user.avatar,
      isVerified: user.isVerified
    });
  }

  private async handleSpeakerLeave(
    socket: any,
    room: DebateRoom,
    userId: string
  ): Promise<void> {
    const speaker = room.speakers.get(userId);
    if (!speaker) return;

    room.speakers.delete(userId);

    // Update database
    await this.db('debate_speakers')
      .where('live_debate_id', room.liveDebateId)
      .where('user_id', userId)
      .update({
        status: 'left',
        left_at: new Date(),
        updated_at: new Date()
      });

    // Update speaker count
    await this.db('live_debates')
      .where('id', room.liveDebateId)
      .update({
        current_speakers: room.speakers.size,
        updated_at: new Date()
      });

    // Broadcast speaker left
    this.io.to(`debate:${room.id}`).emit('debate:speaker:left', { userId });
  }

  private async handleViewerJoin(
    socket: any,
    room: DebateRoom,
    userId: string,
    user: any
  ): Promise<void> {
    room.viewers.add(socket.id);

    // Record viewer in database (sample, not all 500k)
    await this.db('debate_viewers').insert({
      id: uuidv4(),
      live_debate_id: room.liveDebateId,
      user_id: userId,
      socket_id: socket.id,
      joined_at: new Date(),
      created_at: new Date()
    });

    // Update viewer count
    await this.updateViewerCount(room.liveDebateId, room.viewers.size);

    // Broadcast updated viewer count
    this.io.to(`debate:${room.id}`).emit('debate:viewer-count', {
      count: room.viewers.size
    });
  }

  private async updateViewerCount(debateId: string, count: number): Promise<void> {
    await this.db('live_debates')
      .where('id', debateId)
      .update({
        viewer_count: count,
        peak_viewer_count: this.db.raw('GREATEST(peak_viewer_count, ?)', [count]),
        updated_at: new Date()
      });
  }

  private async checkCommentRateLimit(userId: string, debateId: string): Promise<boolean> {
    // Check last comment time
    const lastComment = await this.db('debate_live_comments')
      .where('user_id', userId)
      .where('live_debate_id', debateId)
      .orderBy('created_at', 'desc')
      .first();

    if (lastComment) {
      const timeSinceLastComment = Date.now() - new Date(lastComment.created_at).getTime();
      // Allow 1 comment per 3 seconds
      if (timeSinceLastComment < 3000) {
        return false;
      }
    }

    return true;
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Debate Signaling Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        activeRooms: this.rooms.size
      });
    });

    // Get debate room info
    this.app.get('/debates/:debateId/room', authenticateToken, async (req, res) => {
      try {
        const { debateId } = req.params;
        const room = this.rooms.get(debateId);

        if (!room) {
          return res.status(404).json({
            success: false,
            error: 'Debate room not found'
          });
        }

        res.json({
          success: true,
          data: {
            debateId: room.id,
            speakers: Array.from(room.speakers.values()),
            viewerCount: room.viewers.size,
            isActive: room.isActive
          }
        });
      } catch (error: any) {
        this.logger.error('Error getting room info', { error: error.message });
        res.status(500).json({
          success: false,
          error: 'Failed to get room info'
        });
      }
    });
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  private setupCleanupTasks(): void {
    // Cleanup ended debates every 5 minutes
    setInterval(async () => {
      try {
        const endedDebates = await this.db('live_debates')
          .where('status', 'ended')
          .where('ended_at', '<', this.db.raw("NOW() - INTERVAL '1 hour'"));

        for (const debate of endedDebates) {
          this.rooms.delete(debate.id);
        }

        this.logger.info('Cleaned up ended debates', { count: endedDebates.length });
      } catch (error: any) {
        this.logger.error('Error cleaning up debates', { error: error.message });
      }
    }, 5 * 60 * 1000);
  }

  public start(): void {
    const port = this.config.port || 3019;
    
    this.server.listen(port, () => {
      this.logger.info(`Debate Signaling Service started on port ${port}`, {
        environment: this.config.environment,
        version: process.env.npm_package_version || '1.0.0'
      });
    });

    // Graceful shutdown
    process.on('SIGTERM', () => {
      this.logger.info('SIGTERM received, shutting down gracefully');
      this.server.close(() => {
        process.exit(0);
      });
    });

    process.on('SIGINT', () => {
      this.logger.info('SIGINT received, shutting down gracefully');
      this.server.close(() => {
        process.exit(0);
      });
    });
  }
}

export default DebateSignalingService;

