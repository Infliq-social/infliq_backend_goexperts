import express from 'express';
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

interface CallSession {
  id: string;
  callerId: string;
  calleeId: string;
  roomId?: string;
  type: 'audio' | 'video';
  status: 'initiating' | 'ringing' | 'connecting' | 'active' | 'ended' | 'rejected' | 'missed' | 'busy';
  startedAt: Date;
  answeredAt?: Date;
  endedAt?: Date;
  duration?: number;
  quality: {
    audioQuality: number;
    videoQuality: number;
    networkQuality: number;
  };
  participants: CallParticipant[];
  metadata: {
    callerIP?: string;
    calleeIP?: string;
    userAgent?: string;
    deviceType?: string;
    networkType?: string;
  };
}

interface CallParticipant {
  id: string;
  userId: string;
  name: string;
  avatar?: string;
  joinedAt: Date;
  leftAt?: Date;
  isMuted: boolean;
  isVideoEnabled: boolean;
  isSpeakerEnabled: boolean;
  connectionQuality: 'excellent' | 'good' | 'fair' | 'poor';
  networkStats: {
    rtt: number;
    packetLoss: number;
    bandwidth: number;
    jitter: number;
  };
}

interface CallRoom {
  id: string;
  name: string;
  type: 'audio' | 'video';
  creatorId: string;
  participants: CallParticipant[];
  maxParticipants: number;
  isActive: boolean;
  createdAt: Date;
  endedAt?: Date;
  settings: {
    recordingEnabled: boolean;
    screenSharingEnabled: boolean;
    waitingRoomEnabled: boolean;
    muteOnJoin: boolean;
  };
}

interface CallHistory {
  id: string;
  userId: string;
  sessionId: string;
  type: 'incoming' | 'outgoing' | 'missed';
  participantId: string;
  participantName: string;
  participantAvatar?: string;
  duration: number;
  quality: number;
  timestamp: Date;
  status: 'completed' | 'missed' | 'rejected' | 'busy';
}

interface CallSettings {
  userId: string;
  incomingCallsEnabled: boolean;
  videoCallsEnabled: boolean;
  groupCallsEnabled: boolean;
  recordingEnabled: boolean;
  screenSharingEnabled: boolean;
  doNotDisturb: boolean;
  doNotDisturbSchedule: {
    enabled: boolean;
    startTime: string;
    endTime: string;
    timezone: string;
  };
  ringtone: string;
  vibrationEnabled: boolean;
  autoAnswer: boolean;
  autoAnswerDelay: number;
  qualityPreference: 'auto' | 'high' | 'medium' | 'low';
  bandwidthLimit: number;
}

class CallManagementService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private activeSessions: Map<string, CallSession>;
  private activeRooms: Map<string, CallRoom>;
  private userPresence: Map<string, 'online' | 'away' | 'busy' | 'offline'>;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Call-Management-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.activeSessions = new Map();
    this.activeRooms = new Map();
    this.userPresence = new Map();

    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
    this.setupCleanupTasks();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    this.app.use(requestLogger('Call-Management-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Call Management Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        activeSessions: this.activeSessions.size,
        activeRooms: this.activeRooms.size,
        onlineUsers: this.userPresence.size
      });
    });

    // Call initiation
    this.app.post('/calls/initiate', authenticateToken, this.initiateCall.bind(this));
    this.app.post('/calls/:callId/accept', authenticateToken, this.acceptCall.bind(this));
    this.app.post('/calls/:callId/reject', authenticateToken, this.rejectCall.bind(this));
    this.app.post('/calls/:callId/end', authenticateToken, this.endCall.bind(this));
    this.app.get('/calls/:callId', authenticateToken, this.getCallDetails.bind(this));
    this.app.get('/calls/active', authenticateToken, this.getActiveCalls.bind(this));

    // Group calls
    this.app.post('/rooms/create', authenticateToken, this.createCallRoom.bind(this));
    this.app.post('/rooms/:roomId/join', authenticateToken, this.joinCallRoom.bind(this));
    this.app.post('/rooms/:roomId/leave', authenticateToken, this.leaveCallRoom.bind(this));
    this.app.get('/rooms/:roomId', authenticateToken, this.getCallRoom.bind(this));
    this.app.get('/rooms', authenticateToken, this.getCallRooms.bind(this));
    this.app.post('/rooms/:roomId/end', authenticateToken, this.endCallRoom.bind(this));

    // Call history
    this.app.get('/history', authenticateToken, this.getCallHistory.bind(this));
    this.app.delete('/history/:historyId', authenticateToken, this.deleteCallHistory.bind(this));
    this.app.post('/history/clear', authenticateToken, this.clearCallHistory.bind(this));

    // Call settings
    this.app.get('/settings', authenticateToken, this.getCallSettings.bind(this));
    this.app.put('/settings', authenticateToken, this.updateCallSettings.bind(this));
    this.app.post('/settings/reset', authenticateToken, this.resetCallSettings.bind(this));

    // User presence
    this.app.get('/presence/:userId', authenticateToken, this.getUserPresence.bind(this));
    this.app.put('/presence', authenticateToken, this.updateUserPresence.bind(this));
    this.app.get('/presence/online', authenticateToken, this.getOnlineUsers.bind(this));

    // Call analytics
    this.app.get('/analytics', authenticateToken, this.getCallAnalytics.bind(this));
    this.app.get('/analytics/:callId', authenticateToken, this.getCallAnalyticsDetails.bind(this));
    this.app.post('/analytics/report', authenticateToken, this.reportCallAnalytics.bind(this));

    // Call quality
    this.app.post('/quality/report', authenticateToken, this.reportCallQuality.bind(this));
    this.app.get('/quality/:callId', authenticateToken, this.getCallQuality.bind(this));

    // Call recording
    this.app.post('/recording/start', authenticateToken, this.startCallRecording.bind(this));
    this.app.post('/recording/stop', authenticateToken, this.stopCallRecording.bind(this));
    this.app.get('/recording/:recordingId', authenticateToken, this.getCallRecording.bind(this));

    // Screen sharing
    this.app.post('/screen-share/start', authenticateToken, this.startScreenShare.bind(this));
    this.app.post('/screen-share/stop', authenticateToken, this.stopScreenShare.bind(this));

    // Call notifications
    this.app.post('/notifications/send', authenticateToken, this.sendCallNotification.bind(this));
    this.app.get('/notifications/:userId', authenticateToken, this.getCallNotifications.bind(this));
  }

  private async initiateCall(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { calleeId, type, roomId, metadata } = req.body;

      // Validate callee exists
      const callee = await this.db('users').where({ id: calleeId }).first();
      if (!callee) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Check if callee is online
      const calleePresence = await this.getUserPresenceFromCache(calleeId);
      if (calleePresence === 'offline') {
        throw new CustomError('User is offline', 400, 'USER_OFFLINE');
      }

      // Check if callee is busy
      if (calleePresence === 'busy') {
        throw new CustomError('User is busy', 400, 'USER_BUSY');
      }

      // Check if callee has incoming calls enabled
      const calleeSettings = await this.getCallSettingsFromDB(calleeId);
      if (!calleeSettings.incomingCallsEnabled) {
        throw new CustomError('User has disabled incoming calls', 400, 'CALLS_DISABLED');
      }

      // Check if callee is in do not disturb mode
      if (calleeSettings.doNotDisturb && await this.isInDoNotDisturbTime(calleeSettings.doNotDisturbSchedule)) {
        throw new CustomError('User is in do not disturb mode', 400, 'DO_NOT_DISTURB');
      }

      // Check if caller is already in a call
      const existingCall = await this.getActiveCallForUser(userId);
      if (existingCall) {
        throw new CustomError('You are already in a call', 400, 'ALREADY_IN_CALL');
      }

      // Create call session
      const sessionId = uuidv4();
      const callSession: CallSession = {
        id: sessionId,
        callerId: userId,
        calleeId,
        roomId,
        type,
        status: 'initiating',
        startedAt: new Date(),
        quality: {
          audioQuality: 0,
          videoQuality: 0,
          networkQuality: 0
        },
        participants: [
          {
            id: uuidv4(),
            userId,
            name: req.user!.name,
            avatar: req.user!.avatar,
            joinedAt: new Date(),
            isMuted: false,
            isVideoEnabled: type === 'video',
            isSpeakerEnabled: false,
            connectionQuality: 'good',
            networkStats: {
              rtt: 0,
              packetLoss: 0,
              bandwidth: 0,
              jitter: 0
            }
          }
        ],
        metadata: {
          callerIP: req.ip,
          userAgent: req.get('User-Agent'),
          deviceType: metadata?.deviceType,
          networkType: metadata?.networkType
        }
      };

      this.activeSessions.set(sessionId, callSession);
      await this.redis.setex(`call_session:${sessionId}`, 3600, JSON.stringify(callSession));

      // Store in database
      await this.db('call_sessions').insert({
        id: sessionId,
        caller_id: userId,
        callee_id: calleeId,
        room_id: roomId,
        type,
        status: 'initiating',
        started_at: new Date(),
        metadata: JSON.stringify(callSession.metadata)
      });

      // Update caller presence to busy
      await this.updateUserPresenceInCache(userId, 'busy');

      // Send call notification to callee
      await this.sendCallNotificationToUser(calleeId, {
        type: 'incoming_call',
        sessionId,
        callerId: userId,
        callerName: req.user!.name,
        callerAvatar: req.user!.avatar,
        callType: type,
        timestamp: new Date()
      });

      this.logger.info('Call initiated', { sessionId, callerId: userId, calleeId, type });
      res.json({
        success: true,
        sessionId,
        calleeId,
        calleeName: callee.name,
        calleeAvatar: callee.avatar,
        type,
        status: 'initiating',
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Initiate call error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async acceptCall(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { callId } = req.params;
      const userId = req.user!.userId;

      const session = this.activeSessions.get(callId);
      if (!session) {
        throw new CustomError('Call session not found', 404, 'SESSION_NOT_FOUND');
      }

      if (session.calleeId !== userId) {
        throw new CustomError('Unauthorized', 403, 'UNAUTHORIZED');
      }

      if (session.status !== 'ringing') {
        throw new CustomError('Call is not in ringing state', 400, 'INVALID_CALL_STATE');
      }

      // Update session status
      session.status = 'connecting';
      session.answeredAt = new Date();
      
      // Add callee as participant
      const callee = await this.db('users').where({ id: userId }).first();
      session.participants.push({
        id: uuidv4(),
        userId,
        name: callee.name,
        avatar: callee.avatar,
        joinedAt: new Date(),
        isMuted: false,
        isVideoEnabled: session.type === 'video',
        isSpeakerEnabled: false,
        connectionQuality: 'good',
        networkStats: {
          rtt: 0,
          packetLoss: 0,
          bandwidth: 0,
          jitter: 0
        }
      });

      this.activeSessions.set(callId, session);
      await this.redis.setex(`call_session:${callId}`, 3600, JSON.stringify(session));

      // Update database
      await this.db('call_sessions')
        .where({ id: callId })
        .update({ 
          status: 'connecting', 
          answered_at: new Date() 
        });

      // Update callee presence to busy
      await this.updateUserPresenceInCache(userId, 'busy');

      // Send acceptance notification to caller
      await this.sendCallNotificationToUser(session.callerId, {
        type: 'call_accepted',
        sessionId: callId,
        calleeId: userId,
        calleeName: callee.name,
        timestamp: new Date()
      });

      this.logger.info('Call accepted', { sessionId: callId, callerId: session.callerId, calleeId: userId });
      res.json({
        success: true,
        sessionId: callId,
        status: 'connecting',
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Accept call error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async rejectCall(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { callId } = req.params;
      const { reason } = req.body;
      const userId = req.user!.userId;

      const session = this.activeSessions.get(callId);
      if (!session) {
        throw new CustomError('Call session not found', 404, 'SESSION_NOT_FOUND');
      }

      if (session.calleeId !== userId) {
        throw new CustomError('Unauthorized', 403, 'UNAUTHORIZED');
      }

      // Update session status
      session.status = 'rejected';
      session.endedAt = new Date();
      this.activeSessions.delete(callId);
      await this.redis.del(`call_session:${callId}`);

      // Update database
      await this.db('call_sessions')
        .where({ id: callId })
        .update({ 
          status: 'rejected', 
          ended_at: new Date(),
          rejection_reason: reason 
        });

      // Add to call history
      await this.addToCallHistory(session.callerId, {
        sessionId: callId,
        type: 'outgoing',
        participantId: session.calleeId,
        participantName: (await this.db('users').where({ id: session.calleeId }).first()).name,
        duration: 0,
        quality: 0,
        status: 'rejected'
      });

      await this.addToCallHistory(session.calleeId, {
        sessionId: callId,
        type: 'incoming',
        participantId: session.callerId,
        participantName: (await this.db('users').where({ id: session.callerId }).first()).name,
        duration: 0,
        quality: 0,
        status: 'rejected'
      });

      // Send rejection notification to caller
      await this.sendCallNotificationToUser(session.callerId, {
        type: 'call_rejected',
        sessionId: callId,
        calleeId: userId,
        reason: reason || 'Call rejected',
        timestamp: new Date()
      });

      this.logger.info('Call rejected', { sessionId: callId, callerId: session.callerId, calleeId: userId, reason });
      res.json({
        success: true,
        sessionId: callId,
        status: 'rejected',
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Reject call error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async endCall(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { callId } = req.params;
      const { reason } = req.body;
      const userId = req.user!.userId;

      const session = this.activeSessions.get(callId);
      if (!session) {
        throw new CustomError('Call session not found', 404, 'SESSION_NOT_FOUND');
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        throw new CustomError('Unauthorized', 403, 'UNAUTHORIZED');
      }

      // Calculate duration
      const duration = Date.now() - session.startedAt.getTime();
      const durationSeconds = Math.floor(duration / 1000);

      // Update session status
      session.status = 'ended';
      session.endedAt = new Date();
      session.duration = durationSeconds;
      this.activeSessions.delete(callId);
      await this.redis.del(`call_session:${callId}`);

      // Update database
      await this.db('call_sessions')
        .where({ id: callId })
        .update({ 
          status: 'ended', 
          ended_at: new Date(),
          duration: durationSeconds,
          end_reason: reason 
        });

      // Add to call history
      const callerName = (await this.db('users').where({ id: session.callerId }).first()).name;
      const calleeName = (await this.db('users').where({ id: session.calleeId }).first()).name;

      await this.addToCallHistory(session.callerId, {
        sessionId: callId,
        type: 'outgoing',
        participantId: session.calleeId,
        participantName: calleeName,
        duration: durationSeconds,
        quality: this.calculateAverageQuality(session.quality),
        status: 'completed'
      });

      await this.addToCallHistory(session.calleeId, {
        sessionId: callId,
        type: 'incoming',
        participantId: session.callerId,
        participantName: callerName,
        duration: durationSeconds,
        quality: this.calculateAverageQuality(session.quality),
        status: 'completed'
      });

      // Update user presence back to online
      await this.updateUserPresenceInCache(session.callerId, 'online');
      await this.updateUserPresenceInCache(session.calleeId, 'online');

      // Send end notification to other participant
      const otherUserId = session.callerId === userId ? session.calleeId : session.callerId;
      await this.sendCallNotificationToUser(otherUserId, {
        type: 'call_ended',
        sessionId: callId,
        endedBy: userId,
        duration: durationSeconds,
        reason: reason || 'Call ended',
        timestamp: new Date()
      });

      this.logger.info('Call ended', { sessionId: callId, callerId: session.callerId, calleeId: session.calleeId, duration: durationSeconds });
      res.json({
        success: true,
        sessionId: callId,
        status: 'ended',
        duration: durationSeconds,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('End call error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getCallDetails(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { callId } = req.params;
      const userId = req.user!.userId;

      const session = this.activeSessions.get(callId);
      if (!session) {
        // Try to get from database
        const dbSession = await this.db('call_sessions')
          .where({ id: callId })
          .first();

        if (!dbSession) {
          throw new CustomError('Call session not found', 404, 'SESSION_NOT_FOUND');
        }

        // Check if user is participant
        if (dbSession.caller_id !== userId && dbSession.callee_id !== userId) {
          throw new CustomError('Unauthorized', 403, 'UNAUTHORIZED');
        }

        res.json({
          id: dbSession.id,
          callerId: dbSession.caller_id,
          calleeId: dbSession.callee_id,
          roomId: dbSession.room_id,
          type: dbSession.type,
          status: dbSession.status,
          startedAt: dbSession.started_at,
          answeredAt: dbSession.answered_at,
          endedAt: dbSession.ended_at,
          duration: dbSession.duration,
          metadata: JSON.parse(dbSession.metadata || '{}')
        });
        return;
      }

      // Check if user is participant
      if (session.callerId !== userId && session.calleeId !== userId) {
        throw new CustomError('Unauthorized', 403, 'UNAUTHORIZED');
      }

      res.json({
        id: session.id,
        callerId: session.callerId,
        calleeId: session.calleeId,
        roomId: session.roomId,
        type: session.type,
        status: session.status,
        startedAt: session.startedAt,
        answeredAt: session.answeredAt,
        endedAt: session.endedAt,
        duration: session.duration,
        quality: session.quality,
        participants: session.participants,
        metadata: session.metadata
      });

    } catch (error) {
      this.logger.error('Get call details error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getActiveCalls(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const activeCalls = [];
      for (const session of this.activeSessions.values()) {
        if (session.callerId === userId || session.calleeId === userId) {
          activeCalls.push({
            id: session.id,
            callerId: session.callerId,
            calleeId: session.calleeId,
            roomId: session.roomId,
            type: session.type,
            status: session.status,
            startedAt: session.startedAt,
            participants: session.participants.length,
            quality: session.quality
          });
        }
      }

      res.json({
        activeCalls,
        count: activeCalls.length,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Get active calls error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Group call methods
  private async createCallRoom(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { name, type, maxParticipants, settings } = req.body;

      const roomId = uuidv4();
      const room: CallRoom = {
        id: roomId,
        name: name || `Room ${roomId.substring(0, 8)}`,
        type: type || 'video',
        creatorId: userId,
        participants: [],
        maxParticipants: maxParticipants || 10,
        isActive: true,
        createdAt: new Date(),
        settings: {
          recordingEnabled: settings?.recordingEnabled || false,
          screenSharingEnabled: settings?.screenSharingEnabled || true,
          waitingRoomEnabled: settings?.waitingRoomEnabled || false,
          muteOnJoin: settings?.muteOnJoin || false
        }
      };

      this.activeRooms.set(roomId, room);

      // Store in database
      await this.db('call_rooms').insert({
        id: roomId,
        name: room.name,
        type: room.type,
        creator_id: userId,
        max_participants: room.maxParticipants,
        settings: JSON.stringify(room.settings),
        is_active: true,
        created_at: new Date()
      });

      this.logger.info('Call room created', { roomId, creatorId: userId, name: room.name });
      res.json({
        success: true,
        roomId,
        name: room.name,
        type: room.type,
        maxParticipants: room.maxParticipants,
        settings: room.settings,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Create call room error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async joinCallRoom(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { roomId } = req.params;
      const userId = req.user!.userId;

      const room = this.activeRooms.get(roomId);
      if (!room) {
        throw new CustomError('Call room not found', 404, 'ROOM_NOT_FOUND');
      }

      if (room.participants.length >= room.maxParticipants) {
        throw new CustomError('Room is full', 400, 'ROOM_FULL');
      }

      // Check if user is already in the room
      const existingParticipant = room.participants.find(p => p.userId === userId);
      if (existingParticipant) {
        throw new CustomError('Already in room', 400, 'ALREADY_IN_ROOM');
      }

      // Add participant
      const user = await this.db('users').where({ id: userId }).first();
      const participant: CallParticipant = {
        id: uuidv4(),
        userId,
        name: user.name,
        avatar: user.avatar,
        joinedAt: new Date(),
        isMuted: room.settings.muteOnJoin,
        isVideoEnabled: room.type === 'video',
        isSpeakerEnabled: false,
        connectionQuality: 'good',
        networkStats: {
          rtt: 0,
          packetLoss: 0,
          bandwidth: 0,
          jitter: 0
        }
      };

      room.participants.push(participant);
      this.activeRooms.set(roomId, room);

      this.logger.info('User joined call room', { roomId, userId, participantCount: room.participants.length });
      res.json({
        success: true,
        roomId,
        participant: {
          id: participant.id,
          userId: participant.userId,
          name: participant.name,
          avatar: participant.avatar,
          joinedAt: participant.joinedAt
        },
        participants: room.participants.map(p => ({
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

    } catch (error) {
      this.logger.error('Join call room error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async leaveCallRoom(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { roomId } = req.params;
      const userId = req.user!.userId;

      const room = this.activeRooms.get(roomId);
      if (!room) {
        throw new CustomError('Call room not found', 404, 'ROOM_NOT_FOUND');
      }

      const participantIndex = room.participants.findIndex(p => p.userId === userId);
      if (participantIndex === -1) {
        throw new CustomError('Not in room', 400, 'NOT_IN_ROOM');
      }

      const participant = room.participants[participantIndex];
      participant.leftAt = new Date();
      room.participants.splice(participantIndex, 1);
      this.activeRooms.set(roomId, room);

      // If room is empty, mark as inactive
      if (room.participants.length === 0) {
        room.isActive = false;
        room.endedAt = new Date();
        this.activeRooms.delete(roomId);

        // Update database
        await this.db('call_rooms')
          .where({ id: roomId })
          .update({ is_active: false, ended_at: new Date() });
      }

      this.logger.info('User left call room', { roomId, userId, participantCount: room.participants.length });
      res.json({
        success: true,
        roomId,
        participantId: participant.id,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Leave call room error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private async getActiveCallForUser(userId: string): Promise<CallSession | null> {
    for (const session of this.activeSessions.values()) {
      if ((session.callerId === userId || session.calleeId === userId) && 
          ['initiating', 'ringing', 'connecting', 'active'].includes(session.status)) {
        return session;
      }
    }
    return null;
  }

  private async getUserPresenceFromCache(userId: string): Promise<'online' | 'away' | 'busy' | 'offline'> {
    const presence = await this.redis.get(`user_presence:${userId}`);
    return (presence as any) || 'offline';
  }

  private async updateUserPresenceInCache(userId: string, presence: 'online' | 'away' | 'busy' | 'offline'): Promise<void> {
    await this.redis.setex(`user_presence:${userId}`, 3600, presence);
    this.userPresence.set(userId, presence);
  }

  private async getCallSettingsFromDB(userId: string): Promise<CallSettings> {
    const settings = await this.db('call_settings')
      .where({ user_id: userId })
      .first();

    if (!settings) {
      // Return default settings
      return {
        userId,
        incomingCallsEnabled: true,
        videoCallsEnabled: true,
        groupCallsEnabled: true,
        recordingEnabled: false,
        screenSharingEnabled: true,
        doNotDisturb: false,
        doNotDisturbSchedule: {
          enabled: false,
          startTime: '22:00',
          endTime: '08:00',
          timezone: 'UTC'
        },
        ringtone: 'default',
        vibrationEnabled: true,
        autoAnswer: false,
        autoAnswerDelay: 0,
        qualityPreference: 'auto',
        bandwidthLimit: 0
      };
    }

    return {
      userId: settings.user_id,
      incomingCallsEnabled: settings.incoming_calls_enabled,
      videoCallsEnabled: settings.video_calls_enabled,
      groupCallsEnabled: settings.group_calls_enabled,
      recordingEnabled: settings.recording_enabled,
      screenSharingEnabled: settings.screen_sharing_enabled,
      doNotDisturb: settings.do_not_disturb,
      doNotDisturbSchedule: JSON.parse(settings.do_not_disturb_schedule || '{}'),
      ringtone: settings.ringtone,
      vibrationEnabled: settings.vibration_enabled,
      autoAnswer: settings.auto_answer,
      autoAnswerDelay: settings.auto_answer_delay,
      qualityPreference: settings.quality_preference,
      bandwidthLimit: settings.bandwidth_limit
    };
  }

  private async isInDoNotDisturbTime(schedule: any): Promise<boolean> {
    if (!schedule.enabled) return false;

    const now = new Date();
    const currentTime = now.toTimeString().substring(0, 5);
    
    return currentTime >= schedule.startTime && currentTime <= schedule.endTime;
  }

  private async sendCallNotificationToUser(userId: string, notification: any): Promise<void> {
    // Store notification in database
    await this.db('call_notifications').insert({
      id: uuidv4(),
      user_id: userId,
      type: notification.type,
      data: JSON.stringify(notification),
      read: false,
      created_at: new Date()
    });

    // Send via Redis pub/sub for real-time delivery
    await this.redis.publish(`call_notifications:${userId}`, JSON.stringify(notification));
  }

  private async addToCallHistory(userId: string, historyData: any): Promise<void> {
    await this.db('call_history').insert({
      id: uuidv4(),
      user_id: userId,
      session_id: historyData.sessionId,
      type: historyData.type,
      participant_id: historyData.participantId,
      participant_name: historyData.participantName,
      duration: historyData.duration,
      quality: historyData.quality,
      status: historyData.status,
      timestamp: new Date()
    });
  }

  private calculateAverageQuality(quality: any): number {
    return Math.round((quality.audioQuality + quality.videoQuality + quality.networkQuality) / 3);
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
      for (const [roomId, room] of this.activeRooms.entries()) {
        if (room.participants.length === 0 && now - room.createdAt.getTime() > 60 * 60 * 1000) { // 1 hour
          this.activeRooms.delete(roomId);
        }
      }
    }, 10 * 60 * 1000);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3020;
    
    this.app.listen(port, () => {
      this.logger.info(`Call Management Service started on port ${port}`, {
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

export default CallManagementService;
