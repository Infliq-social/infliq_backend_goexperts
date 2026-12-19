import express from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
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

interface CallRoom {
  id: string;
  name: string;
  type: 'audio' | 'video';
  participants: Map<string, Participant>;
  maxParticipants: number;
  createdAt: Date;
  isActive: boolean;
  creatorId: string;
}

interface Participant {
  id: string;
  userId: string;
  socketId: string;
  name: string;
  avatar?: string;
  isMuted: boolean;
  isVideoEnabled: boolean;
  isSpeakerEnabled: boolean;
  joinedAt: Date;
  lastSeen: Date;
  connectionQuality: 'excellent' | 'good' | 'fair' | 'poor';
  networkStats: {
    rtt: number;
    packetLoss: number;
    bandwidth: number;
  };
}

interface CallSession {
  id: string;
  callerId: string;
  calleeId: string;
  roomId?: string;
  type: 'audio' | 'video';
  status: 'initiating' | 'ringing' | 'connecting' | 'active' | 'ended' | 'rejected' | 'missed';
  startedAt: Date;
  endedAt?: Date;
  duration?: number;
  quality: {
    audioQuality: number;
    videoQuality: number;
    networkQuality: number;
  };
}

interface SignalingMessage {
  type: 'offer' | 'answer' | 'ice-candidate' | 'call-initiate' | 'call-accept' | 'call-reject' | 'call-end' | 'mute-toggle' | 'video-toggle' | 'speaker-toggle' | 'network-stats' | 'reconnect';
  data: any;
  timestamp: Date;
  from: string;
  to: string;
  roomId?: string;
}

class SignalingService {
  private app: express.Application;
  private server: any;
  private io: SocketIOServer;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private rooms: Map<string, CallRoom>;
  private activeSessions: Map<string, CallSession>;
  private userSockets: Map<string, string>; // userId -> socketId

  constructor(config: ServiceConfig) {
    this.app = express();
    this.server = createServer(this.app);
    this.config = config;
    this.logger = Logger.getInstance('Signaling-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.rooms = new Map();
    this.activeSessions = new Map();
    this.userSockets = new Map();

    this.setupMiddleware();
    this.setupSocketIO();
    this.setupRoutes();
    this.setupErrorHandling();
    this.setupCleanupTasks();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    this.app.use(requestLogger('Signaling-Service'));
  }

  private setupSocketIO(): void {
    this.io = new SocketIOServer(this.server, {
      cors: {
        origin: true,
        methods: ['GET', 'POST'],
        credentials: true
      },
      transports: ['websocket', 'polling'],
      pingTimeout: 60000,
      pingInterval: 25000
    });

    // Authentication middleware
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace('Bearer ', '');
        
        if (!token) {
          return next(new Error('Authentication token required'));
        }

        // Mock tokens trust the query userId, so they need an explicit dev opt-in.
        const allowDevTokens = process.env['ALLOW_DEV_TOKENS'] === 'true' && process.env['NODE_ENV'] !== 'production';
        if (allowDevTokens && token.startsWith('mock-token-')) {
          const queryUserId = socket.handshake.query.userId;
          socket.data.userId = typeof queryUserId === 'string' && queryUserId ? queryUserId : 'mock-user';
          socket.data.user = { userId: socket.data.userId, username: 'mock-user' };
          return next();
        }

        const secret = process.env['JWT_SECRET'];
        if (!secret) {
          this.logger.error('JWT_SECRET is not configured; rejecting socket authentication');
          return next(new Error('Invalid authentication token'));
        }
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as any;
        if (!decoded?.userId) {
          return next(new Error('Invalid authentication token'));
        }
        socket.data.userId = decoded.userId;
        socket.data.user = decoded;
        next();
      } catch (error) {
        next(new Error('Invalid authentication token'));
      }
    });

    this.io.on('connection', (socket) => {
      this.handleConnection(socket);
    });
  }

  private async handleConnection(socket: any): Promise<void> {
    const userId = socket.data.userId;
    const socketId = socket.id;

    this.logger.info('User connected to signaling server', { userId, socketId });

    // Store user socket mapping
    this.userSockets.set(userId, socketId);
    await this.redis.setex(`user_socket:${userId}`, 3600, socketId); // 1 hour TTL

    // Join user to their personal room for direct messages
    socket.join(`user:${userId}`);

    // Handle signaling events
    socket.on('call:initiate', (data) => this.handleCallInitiate(socket, data));
    socket.on('call:accept', (data) => this.handleCallAccept(socket, data));
    socket.on('call:reject', (data) => this.handleCallReject(socket, data));
    socket.on('call:end', (data) => this.handleCallEnd(socket, data));
    socket.on('call:answer', (data) => this.handleCallAnswer(socket, data));
    socket.on('call:offer', (data) => this.handleCallOffer(socket, data));
    socket.on('ice:candidate', (data) => this.handleIceCandidate(socket, data));
    socket.on('room:join', (data) => this.handleRoomJoin(socket, data));
    socket.on('room:leave', (data) => this.handleRoomLeave(socket, data));
    socket.on('room:create', (data) => this.handleRoomCreate(socket, data));
    socket.on('media:toggle', (data) => this.handleMediaToggle(socket, data));
    socket.on('network:stats', (data) => this.handleNetworkStats(socket, data));
    socket.on('call:reconnect', (data) => this.handleCallReconnect(socket, data));

    // Handle disconnection
    socket.on('disconnect', (reason) => this.handleDisconnection(socket, reason));

    // Send connection confirmation
    socket.emit('signaling:connected', {
      userId,
      socketId,
      timestamp: new Date(),
      serverTime: Date.now()
    });
  }

  private async handleCallInitiate(socket: any, data: any): Promise<void> {
    try {
      const { calleeId, type, roomId } = data;
      const callerId = socket.data.userId;

      // Validate callee exists
      const callee = await this.db('users').where({ id: calleeId }).first();
      if (!callee) {
        socket.emit('call:error', { message: 'User not found', code: 'USER_NOT_FOUND' });
        return;
      }

      // Check if callee is online
      const calleeSocketId = await this.redis.get(`user_socket:${calleeId}`);
      if (!calleeSocketId) {
        socket.emit('call:error', { message: 'User is offline', code: 'USER_OFFLINE' });
        return;
      }

      // Check if callee is already in a call
      const existingCall = await this.getActiveCallForUser(calleeId);
      if (existingCall) {
        socket.emit('call:error', { message: 'User is busy', code: 'USER_BUSY' });
        return;
      }

      // Create call session
      const sessionId = uuidv4();
      const callSession: CallSession = {
        id: sessionId,
        callerId,
        calleeId,
        roomId,
        type,
        status: 'initiating',
        startedAt: new Date(),
        quality: {
          audioQuality: 0,
          videoQuality: 0,
          networkQuality: 0
        }
      };

      this.activeSessions.set(sessionId, callSession);
      await this.redis.setex(`call_session:${sessionId}`, 3600, JSON.stringify(callSession));

      // Store in database
      await this.db('call_sessions').insert({
        id: sessionId,
        caller_id: callerId,
        callee_id: calleeId,
        room_id: roomId,
        type,
        status: 'initiating',
        started_at: new Date()
      });

      // Send call initiation to callee
      this.io.to(`user:${calleeId}`).emit('call:incoming', {
        sessionId,
        callerId,
        callerName: socket.data.user.name,
        callerAvatar: socket.data.user.avatar,
        type,
        timestamp: new Date()
      });

      // Send confirmation to caller
      socket.emit('call:initiated', {
        sessionId,
        calleeId,
        calleeName: callee.name,
        calleeAvatar: callee.avatar,
        type,
        timestamp: new Date()
      });

      this.logger.info('Call initiated', { sessionId, callerId, calleeId, type });

    } catch (error) {
      this.logger.error('Call initiate error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to initiate call', code: 'INITIATE_FAILED' });
    }
  }

  private async handleCallAccept(socket: any, data: any): Promise<void> {
    try {
      const { sessionId } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Update session status
      session.status = 'connecting';
      this.activeSessions.set(sessionId, session);
      await this.redis.setex(`call_session:${sessionId}`, 3600, JSON.stringify(session));

      // Update database
      await this.db('call_sessions')
        .where({ id: sessionId })
        .update({ status: 'connecting', accepted_at: new Date() });

      // Notify caller
      this.io.to(`user:${session.callerId}`).emit('call:accepted', {
        sessionId,
        calleeId: userId,
        timestamp: new Date()
      });

      // Notify callee
      socket.emit('call:accepted', {
        sessionId,
        callerId: session.callerId,
        timestamp: new Date()
      });

      this.logger.info('Call accepted', { sessionId, callerId: session.callerId, calleeId: userId });

    } catch (error) {
      this.logger.error('Call accept error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to accept call', code: 'ACCEPT_FAILED' });
    }
  }

  private async handleCallReject(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, reason } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Update session status
      session.status = 'rejected';
      session.endedAt = new Date();
      this.activeSessions.delete(sessionId);
      await this.redis.del(`call_session:${sessionId}`);

      // Update database
      await this.db('call_sessions')
        .where({ id: sessionId })
        .update({ status: 'rejected', ended_at: new Date() });

      // Notify caller
      this.io.to(`user:${session.callerId}`).emit('call:rejected', {
        sessionId,
        calleeId: userId,
        reason: reason || 'Call rejected',
        timestamp: new Date()
      });

      this.logger.info('Call rejected', { sessionId, callerId: session.callerId, calleeId: userId, reason });

    } catch (error) {
      this.logger.error('Call reject error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to reject call', code: 'REJECT_FAILED' });
    }
  }

  private async handleCallEnd(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, reason } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Calculate duration
      const duration = Date.now() - session.startedAt.getTime();

      // Update session status
      session.status = 'ended';
      session.endedAt = new Date();
      session.duration = duration;
      this.activeSessions.delete(sessionId);
      await this.redis.del(`call_session:${sessionId}`);

      // Update database
      await this.db('call_sessions')
        .where({ id: sessionId })
        .update({ 
          status: 'ended', 
          ended_at: new Date(),
          duration: Math.floor(duration / 1000) // Store in seconds
        });

      // Notify both participants
      const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
      
      this.io.to(`user:${otherUserId}`).emit('call:ended', {
        sessionId,
        endedBy: userId,
        reason: reason || 'Call ended',
        duration: Math.floor(duration / 1000),
        timestamp: new Date()
      });

      socket.emit('call:ended', {
        sessionId,
        endedBy: userId,
        reason: reason || 'Call ended',
        duration: Math.floor(duration / 1000),
        timestamp: new Date()
      });

      this.logger.info('Call ended', { sessionId, callerId: session.callerId, calleeId: session.calleeId, duration });

    } catch (error) {
      this.logger.error('Call end error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to end call', code: 'END_FAILED' });
    }
  }

  private async handleCallOffer(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, offer, roomId } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Forward offer to the other participant
      const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
      
      this.io.to(`user:${otherUserId}`).emit('call:offer', {
        sessionId,
        offer,
        roomId,
        from: userId,
        timestamp: new Date()
      });

      this.logger.debug('Call offer forwarded', { sessionId, from: userId, to: otherUserId });

    } catch (error) {
      this.logger.error('Call offer error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to send offer', code: 'OFFER_FAILED' });
    }
  }

  private async handleCallAnswer(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, answer, roomId } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Update session status to active
      session.status = 'active';
      this.activeSessions.set(sessionId, session);
      await this.redis.setex(`call_session:${sessionId}`, 3600, JSON.stringify(session));

      // Update database
      await this.db('call_sessions')
        .where({ id: sessionId })
        .update({ status: 'active', connected_at: new Date() });

      // Forward answer to the other participant
      const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
      
      this.io.to(`user:${otherUserId}`).emit('call:answer', {
        sessionId,
        answer,
        roomId,
        from: userId,
        timestamp: new Date()
      });

      this.logger.info('Call answer sent', { sessionId, from: userId, to: otherUserId });

    } catch (error) {
      this.logger.error('Call answer error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to send answer', code: 'ANSWER_FAILED' });
    }
  }

  private async handleIceCandidate(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, candidate, roomId } = data;
      const userId = socket.data.userId;

      const session = this.activeSessions.get(sessionId);
      if (!session) {
        socket.emit('call:error', { message: 'Call session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        socket.emit('call:error', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      // Forward ICE candidate to the other participant
      const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
      
      this.io.to(`user:${otherUserId}`).emit('ice:candidate', {
        sessionId,
        candidate,
        roomId,
        from: userId,
        timestamp: new Date()
      });

      this.logger.debug('ICE candidate forwarded', { sessionId, from: userId, to: otherUserId });

    } catch (error) {
      this.logger.error('ICE candidate error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to send ICE candidate', code: 'ICE_FAILED' });
    }
  }

  private async handleRoomJoin(socket: any, data: any): Promise<void> {
    try {
      const { roomId } = data;
      const userId = socket.data.userId;

      let room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('room:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      // Check if room is full
      if (room.participants.size >= room.maxParticipants) {
        socket.emit('room:error', { message: 'Room is full', code: 'ROOM_FULL' });
        return;
      }

      // Create participant
      const participant: Participant = {
        id: uuidv4(),
        userId,
        socketId: socket.id,
        name: socket.data.user.name,
        avatar: socket.data.user.avatar,
        isMuted: false,
        isVideoEnabled: true,
        isSpeakerEnabled: false,
        joinedAt: new Date(),
        lastSeen: new Date(),
        connectionQuality: 'good',
        networkStats: {
          rtt: 0,
          packetLoss: 0,
          bandwidth: 0
        }
      };

      // Add participant to room
      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      // Join socket to room
      socket.join(roomId);

      // Notify other participants
      socket.to(roomId).emit('room:participant-joined', {
        participant: {
          id: participant.id,
          userId: participant.userId,
          name: participant.name,
          avatar: participant.avatar,
          isMuted: participant.isMuted,
          isVideoEnabled: participant.isVideoEnabled,
          joinedAt: participant.joinedAt
        },
        timestamp: new Date()
      });

      // Send room info to new participant
      socket.emit('room:joined', {
        roomId,
        participants: Array.from(room.participants.values()).map(p => ({
          id: p.id,
          userId: p.userId,
          name: p.name,
          avatar: p.avatar,
          isMuted: p.isMuted,
          isVideoEnabled: p.isVideoEnabled,
          joinedAt: p.joinedAt
        })),
        timestamp: new Date()
      });

      this.logger.info('User joined room', { userId, roomId, participantCount: room.participants.size });

    } catch (error) {
      this.logger.error('Room join error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to join room', code: 'JOIN_FAILED' });
    }
  }

  private async handleRoomLeave(socket: any, data: any): Promise<void> {
    try {
      const { roomId } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('room:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('room:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      // Remove participant from room
      room.participants.delete(userId);
      this.rooms.set(roomId, room);

      // Leave socket from room
      socket.leave(roomId);

      // Notify other participants
      socket.to(roomId).emit('room:participant-left', {
        userId,
        participantId: participant.id,
        timestamp: new Date()
      });

      // If room is empty, mark as inactive
      if (room.participants.size === 0) {
        room.isActive = false;
        this.rooms.delete(roomId);
      }

      this.logger.info('User left room', { userId, roomId, participantCount: room.participants.size });

    } catch (error) {
      this.logger.error('Room leave error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to leave room', code: 'LEAVE_FAILED' });
    }
  }

  private async handleRoomCreate(socket: any, data: any): Promise<void> {
    try {
      const { name, type, maxParticipants } = data;
      const userId = socket.data.userId;

      const roomId = uuidv4();
      const room: CallRoom = {
        id: roomId,
        name: name || `Room ${roomId.substring(0, 8)}`,
        type: type || 'video',
        participants: new Map(),
        maxParticipants: maxParticipants || 10,
        createdAt: new Date(),
        isActive: true,
        creatorId: userId
      };

      this.rooms.set(roomId, room);

      // Store in database
      await this.db('call_rooms').insert({
        id: roomId,
        name: room.name,
        type: room.type,
        creator_id: userId,
        max_participants: room.maxParticipants,
        is_active: true,
        created_at: new Date()
      });

      // Join creator to room
      socket.join(roomId);

      socket.emit('room:created', {
        roomId,
        name: room.name,
        type: room.type,
        maxParticipants: room.maxParticipants,
        timestamp: new Date()
      });

      this.logger.info('Room created', { roomId, creatorId: userId, name: room.name });

    } catch (error) {
      this.logger.error('Room create error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to create room', code: 'CREATE_FAILED' });
    }
  }

  private async handleMediaToggle(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, roomId, type, enabled } = data;
      const userId = socket.data.userId;

      // Forward media toggle to other participants
      if (sessionId) {
        const session = this.activeSessions.get(sessionId);
        if (session) {
          const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
          this.io.to(`user:${otherUserId}`).emit('media:toggle', {
            sessionId,
            type,
            enabled,
            from: userId,
            timestamp: new Date()
          });
        }
      } else if (roomId) {
        socket.to(roomId).emit('media:toggle', {
          roomId,
          type,
          enabled,
          from: userId,
          timestamp: new Date()
        });
      }

      this.logger.debug('Media toggle', { userId, sessionId, roomId, type, enabled });

    } catch (error) {
      this.logger.error('Media toggle error', { error: error.message, userId: socket.data.userId });
      socket.emit('call:error', { message: 'Failed to toggle media', code: 'MEDIA_TOGGLE_FAILED' });
    }
  }

  private async handleNetworkStats(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, roomId, stats } = data;
      const userId = socket.data.userId;

      // Update participant network stats if in room
      if (roomId) {
        const room = this.rooms.get(roomId);
        if (room && room.participants.has(userId)) {
          const participant = room.participants.get(userId)!;
          participant.networkStats = stats;
          participant.lastSeen = new Date();
          room.participants.set(userId, participant);
          this.rooms.set(roomId, room);
        }
      }

      // Update session quality if in call
      if (sessionId) {
        const session = this.activeSessions.get(sessionId);
        if (session) {
          session.quality.networkQuality = this.calculateNetworkQuality(stats);
          this.activeSessions.set(sessionId, session);
        }
      }

      this.logger.debug('Network stats updated', { userId, sessionId, roomId, stats });

    } catch (error) {
      this.logger.error('Network stats error', { error: error.message, userId: socket.data.userId });
    }
  }

  private async handleCallReconnect(socket: any, data: any): Promise<void> {
    try {
      const { sessionId, roomId } = data;
      const userId = socket.data.userId;

      // Update socket mapping
      this.userSockets.set(userId, socket.id);
      await this.redis.setex(`user_socket:${userId}`, 3600, socket.id);

      // Rejoin rooms
      if (roomId) {
        socket.join(roomId);
        socket.emit('call:reconnected', { roomId, timestamp: new Date() });
      }

      // Notify other participants of reconnection
      if (sessionId) {
        const session = this.activeSessions.get(sessionId);
        if (session) {
          const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
          this.io.to(`user:${otherUserId}`).emit('call:participant-reconnected', {
            sessionId,
            userId,
            timestamp: new Date()
          });
        }
      }

      this.logger.info('User reconnected', { userId, sessionId, roomId });

    } catch (error) {
      this.logger.error('Call reconnect error', { error: error.message, userId: socket.data.userId });
    }
  }

  private async handleDisconnection(socket: any, reason: string): Promise<void> {
    const userId = socket.data.userId;
    this.logger.info('User disconnected from signaling server', { userId, reason });

    // Remove socket mapping
    this.userSockets.delete(userId);
    await this.redis.del(`user_socket:${userId}`);

    // Handle active calls and rooms
    await this.handleUserDisconnection(userId, reason);
  }

  private async handleUserDisconnection(userId: string, reason: string): Promise<void> {
    // End active calls
    for (const [sessionId, session] of this.activeSessions.entries()) {
      if (session.callerId === userId || session.calleeId === userId) {
        await this.handleCallEnd({ emit: () => {}, data: { userId } }, { sessionId, reason });
      }
    }

    // Leave rooms
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.participants.has(userId)) {
        const participant = room.participants.get(userId)!;
        room.participants.delete(userId);
        
        if (room.participants.size === 0) {
          this.rooms.delete(roomId);
        } else {
          this.rooms.set(roomId, room);
          // Notify other participants
          this.io.to(roomId).emit('room:participant-left', {
            userId,
            participantId: participant.id,
            reason,
            timestamp: new Date()
          });
        }
      }
    }
  }

  private async getActiveCallForUser(userId: string): Promise<CallSession | null> {
    for (const session of this.activeSessions.values()) {
      if ((session.callerId === userId || session.calleeId === userId) && 
          ['initiating', 'ringing', 'connecting', 'active'].includes(session.status)) {
        return session;
      }
    }
    return null;
  }

  private calculateNetworkQuality(stats: any): number {
    const { rtt, packetLoss, bandwidth } = stats;
    
    let quality = 100;
    
    // Penalize high RTT
    if (rtt > 200) quality -= 30;
    else if (rtt > 100) quality -= 15;
    
    // Penalize packet loss
    if (packetLoss > 5) quality -= 40;
    else if (packetLoss > 2) quality -= 20;
    
    // Penalize low bandwidth
    if (bandwidth < 1) quality -= 30;
    else if (bandwidth < 2) quality -= 15;
    
    return Math.max(0, Math.min(100, quality));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Signaling Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        activeConnections: this.io.engine.clientsCount,
        activeRooms: this.rooms.size,
        activeSessions: this.activeSessions.size
      });
    });

    // Get active rooms
    this.app.get('/rooms', authenticateToken, (req, res) => {
      const rooms = Array.from(this.rooms.values()).map(room => ({
        id: room.id,
        name: room.name,
        type: room.type,
        participantCount: room.participants.size,
        maxParticipants: room.maxParticipants,
        createdAt: room.createdAt,
        isActive: room.isActive
      }));
      
      res.json(rooms);
    });

    // Get call statistics
    this.app.get('/stats', authenticateToken, (req, res) => {
      res.json({
        activeConnections: this.io.engine.clientsCount,
        activeRooms: this.rooms.size,
        activeSessions: this.activeSessions.size,
        totalUsers: this.userSockets.size
      });
    });
  }

  private setupCleanupTasks(): void {
    // Clean up inactive sessions every 5 minutes
    setInterval(() => {
      const now = Date.now();
      for (const [sessionId, session] of this.activeSessions.entries()) {
        if (now - session.startedAt.getTime() > 30 * 60 * 1000) { // 30 minutes
          this.activeSessions.delete(sessionId);
          this.redis.del(`call_session:${sessionId}`);
        }
      }
    }, 5 * 60 * 1000);

    // Clean up inactive rooms every 10 minutes
    setInterval(() => {
      const now = Date.now();
      for (const [roomId, room] of this.rooms.entries()) {
        if (room.participants.size === 0 && now - room.createdAt.getTime() > 60 * 60 * 1000) { // 1 hour
          this.rooms.delete(roomId);
        }
      }
    }, 10 * 60 * 1000);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3017;
    
    this.server.listen(port, '0.0.0.0', () => {
      this.logger.info(`Signaling Service started on port ${port}`, {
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

export default SignalingService;
