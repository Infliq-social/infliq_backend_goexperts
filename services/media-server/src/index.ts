import express from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import mediasoup from 'mediasoup';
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

interface MediaRoom {
  id: string;
  name: string;
  type: 'audio' | 'video';
  participants: Map<string, MediaParticipant>;
  router: mediasoup.types.Router;
  maxParticipants: number;
  createdAt: Date;
  isActive: boolean;
  creatorId: string;
  settings: {
    audioCodec: string;
    videoCodec: string;
    audioBitrate: number;
    videoBitrate: number;
    resolution: string;
    framerate: number;
  };
}

interface MediaParticipant {
  id: string;
  userId: string;
  socketId: string;
  name: string;
  avatar?: string;
  producer: mediasoup.types.Producer | null;
  consumers: Map<string, mediasoup.types.Consumer>;
  audioProducer: mediasoup.types.Producer | null;
  videoProducer: mediasoup.types.Producer | null;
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
    jitter: number;
  };
  transport: {
    send: mediasoup.types.Transport | null;
    recv: mediasoup.types.Transport | null;
  };
}

interface MediaWorker {
  worker: mediasoup.types.Worker;
  routerCount: number;
  isHealthy: boolean;
  lastHealthCheck: Date;
}

class MediaServerService {
  private app: express.Application;
  private server: any;
  private io: SocketIOServer;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;
  private rooms: Map<string, MediaRoom>;
  private workers: MediaWorker[];
  private currentWorkerIndex: number;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.server = createServer(this.app);
    this.config = config;
    this.logger = Logger.getInstance('Media-Server-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    this.rooms = new Map();
    this.workers = [];
    this.currentWorkerIndex = 0;

    this.initializeMediaSoup();
    this.setupMiddleware();
    this.setupSocketIO();
    this.setupRoutes();
    this.setupErrorHandling();
    this.setupCleanupTasks();
  }

  private async initializeMediaSoup(): Promise<void> {
    try {
      // Create mediasoup workers
      const numWorkers = parseInt(process.env.MEDIASOUP_NUM_WORKERS || '4');
      
      for (let i = 0; i < numWorkers; i++) {
        const worker = await mediasoup.createWorker({
          logLevel: 'warn',
          rtcMinPort: 10000 + (i * 1000),
          rtcMaxPort: 19999 + (i * 1000),
          dtlsCertificateFile: process.env.DTLS_CERT_FILE,
          dtlsPrivateKeyFile: process.env.DTLS_KEY_FILE,
        });

        worker.on('died', () => {
          this.logger.error('MediaSoup worker died', { pid: worker.pid });
          this.replaceWorker(worker);
        });

        this.workers.push({
          worker,
          routerCount: 0,
          isHealthy: true,
          lastHealthCheck: new Date()
        });

        this.logger.info('MediaSoup worker created', { pid: worker.pid, index: i });
      }

      this.logger.info('MediaSoup initialized', { workers: this.workers.length });

    } catch (error) {
      this.logger.error('MediaSoup initialization error', { error: error.message });
      throw error;
    }
  }

  private async replaceWorker(deadWorker: mediasoup.types.Worker): Promise<void> {
    try {
      const workerIndex = this.workers.findIndex(w => w.worker === deadWorker);
      if (workerIndex === -1) return;

      const newWorker = await mediasoup.createWorker({
        logLevel: 'warn',
        rtcMinPort: 10000 + (workerIndex * 1000),
        rtcMaxPort: 19999 + (workerIndex * 1000),
        dtlsCertificateFile: process.env.DTLS_CERT_FILE,
        dtlsPrivateKeyFile: process.env.DTLS_KEY_FILE,
      });

      newWorker.on('died', () => {
        this.logger.error('MediaSoup worker died', { pid: newWorker.pid });
        this.replaceWorker(newWorker);
      });

      this.workers[workerIndex] = {
        worker: newWorker,
        routerCount: 0,
        isHealthy: true,
        lastHealthCheck: new Date()
      };

      this.logger.info('MediaSoup worker replaced', { oldPid: deadWorker.pid, newPid: newWorker.pid });

    } catch (error) {
      this.logger.error('Worker replacement error', { error: error.message });
    }
  }

  private getOptimalWorker(): MediaWorker {
    // Round-robin selection with health check
    const healthyWorkers = this.workers.filter(w => w.isHealthy);
    if (healthyWorkers.length === 0) {
      throw new CustomError('No healthy workers available', 503, 'NO_WORKERS_AVAILABLE');
    }

    const worker = healthyWorkers[this.currentWorkerIndex % healthyWorkers.length];
    this.currentWorkerIndex++;
    return worker;
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    this.app.use(requestLogger('Media-Server-Service'));
  }

  private setupSocketIO(): void {
    this.io = new SocketIOServer(this.server, {
      cors: {
        origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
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

        const jwt = require('jsonwebtoken');
        const decoded = jwt.verify(token, process.env.JWT_SECRET!) as any;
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

    this.logger.info('User connected to media server', { userId, socketId });

    // Handle media events
    socket.on('room:join', (data) => this.handleRoomJoin(socket, data));
    socket.on('room:leave', (data) => this.handleRoomLeave(socket, data));
    socket.on('room:create', (data) => this.handleRoomCreate(socket, data));
    socket.on('transport:create', (data) => this.handleTransportCreate(socket, data));
    socket.on('transport:connect', (data) => this.handleTransportConnect(socket, data));
    socket.on('producer:create', (data) => this.handleProducerCreate(socket, data));
    socket.on('consumer:create', (data) => this.handleConsumerCreate(socket, data));
    socket.on('media:toggle', (data) => this.handleMediaToggle(socket, data));
    socket.on('network:stats', (data) => this.handleNetworkStats(socket, data));
    socket.on('room:get-producers', (data) => this.handleGetProducers(socket, data));

    // Handle disconnection
    socket.on('disconnect', (reason) => this.handleDisconnection(socket, reason));

    // Send connection confirmation
    socket.emit('media:connected', {
      userId,
      socketId,
      timestamp: new Date(),
      serverTime: Date.now()
    });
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
      const participant: MediaParticipant = {
        id: uuidv4(),
        userId,
        socketId: socket.id,
        name: socket.data.user.name,
        avatar: socket.data.user.avatar,
        producer: null,
        consumers: new Map(),
        audioProducer: null,
        videoProducer: null,
        isMuted: false,
        isVideoEnabled: true,
        isSpeakerEnabled: false,
        joinedAt: new Date(),
        lastSeen: new Date(),
        connectionQuality: 'good',
        networkStats: {
          rtt: 0,
          packetLoss: 0,
          bandwidth: 0,
          jitter: 0
        },
        transport: {
          send: null,
          recv: null
        }
      };

      // Add participant to room
      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      // Join socket to room
      socket.join(roomId);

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
        routerRtpCapabilities: room.router.rtpCapabilities,
        timestamp: new Date()
      });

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

      this.logger.info('User joined media room', { userId, roomId, participantCount: room.participants.size });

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

      // Close producers and consumers
      if (participant.audioProducer) {
        participant.audioProducer.close();
      }
      if (participant.videoProducer) {
        participant.videoProducer.close();
      }
      
      for (const consumer of participant.consumers.values()) {
        consumer.close();
      }

      // Close transports
      if (participant.transport.send) {
        participant.transport.send.close();
      }
      if (participant.transport.recv) {
        participant.transport.recv.close();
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

      // If room is empty, clean it up
      if (room.participants.size === 0) {
        room.router.close();
        this.rooms.delete(roomId);
        this.logger.info('Media room closed', { roomId });
      }

      this.logger.info('User left media room', { userId, roomId, participantCount: room.participants.size });

    } catch (error) {
      this.logger.error('Room leave error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to leave room', code: 'LEAVE_FAILED' });
    }
  }

  private async handleRoomCreate(socket: any, data: any): Promise<void> {
    try {
      const { name, type, maxParticipants, settings } = data;
      const userId = socket.data.userId;

      const roomId = uuidv4();
      const worker = this.getOptimalWorker();

      // Create mediasoup router
      const router = await worker.worker.createRouter({
        mediaCodecs: this.getMediaCodecs(settings)
      });

      const room: MediaRoom = {
        id: roomId,
        name: name || `Room ${roomId.substring(0, 8)}`,
        type: type || 'video',
        participants: new Map(),
        router,
        maxParticipants: maxParticipants || 10,
        createdAt: new Date(),
        isActive: true,
        creatorId: userId,
        settings: {
          audioCodec: settings?.audioCodec || 'opus',
          videoCodec: settings?.videoCodec || 'VP8',
          audioBitrate: settings?.audioBitrate || 64000,
          videoBitrate: settings?.videoBitrate || 1000000,
          resolution: settings?.resolution || '1280x720',
          framerate: settings?.framerate || 30
        }
      };

      this.rooms.set(roomId, room);
      worker.routerCount++;

      // Store in database
      await this.db('media_rooms').insert({
        id: roomId,
        name: room.name,
        type: room.type,
        creator_id: userId,
        max_participants: room.maxParticipants,
        settings: JSON.stringify(room.settings),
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
        routerRtpCapabilities: router.rtpCapabilities,
        timestamp: new Date()
      });

      this.logger.info('Media room created', { roomId, creatorId: userId, name: room.name });

    } catch (error) {
      this.logger.error('Room create error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to create room', code: 'CREATE_FAILED' });
    }
  }

  private async handleTransportCreate(socket: any, data: any): Promise<void> {
    try {
      const { roomId, direction } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('transport:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('transport:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      // Create transport
      const transport = await room.router.createWebRtcTransport({
        listenIps: this.getListenIps(),
        enableUdp: true,
        enableTcp: true,
        preferUdp: true,
        initialAvailableOutgoingBitrate: 1000000
      });

      // Store transport
      if (direction === 'send') {
        participant.transport.send = transport;
      } else {
        participant.transport.recv = transport;
      }

      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      socket.emit('transport:created', {
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        direction,
        timestamp: new Date()
      });

      this.logger.debug('Transport created', { userId, roomId, direction, transportId: transport.id });

    } catch (error) {
      this.logger.error('Transport create error', { error: error.message, userId: socket.data.userId });
      socket.emit('transport:error', { message: 'Failed to create transport', code: 'TRANSPORT_CREATE_FAILED' });
    }
  }

  private async handleTransportConnect(socket: any, data: any): Promise<void> {
    try {
      const { roomId, transportId, dtlsParameters } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('transport:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('transport:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      // Find transport
      let transport = participant.transport.send?.id === transportId ? participant.transport.send : participant.transport.recv;
      if (!transport) {
        socket.emit('transport:error', { message: 'Transport not found', code: 'TRANSPORT_NOT_FOUND' });
        return;
      }

      // Connect transport
      await transport.connect({ dtlsParameters });

      socket.emit('transport:connected', {
        transportId,
        timestamp: new Date()
      });

      this.logger.debug('Transport connected', { userId, roomId, transportId });

    } catch (error) {
      this.logger.error('Transport connect error', { error: error.message, userId: socket.data.userId });
      socket.emit('transport:error', { message: 'Failed to connect transport', code: 'TRANSPORT_CONNECT_FAILED' });
    }
  }

  private async handleProducerCreate(socket: any, data: any): Promise<void> {
    try {
      const { roomId, transportId, kind, rtpParameters } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('producer:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('producer:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      const transport = participant.transport.send;
      if (!transport || transport.id !== transportId) {
        socket.emit('producer:error', { message: 'Transport not found', code: 'TRANSPORT_NOT_FOUND' });
        return;
      }

      // Create producer
      const producer = await transport.produce({
        kind,
        rtpParameters,
        appData: { userId, kind }
      });

      // Store producer
      if (kind === 'audio') {
        participant.audioProducer = producer;
      } else if (kind === 'video') {
        participant.videoProducer = producer;
      }

      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      // Notify other participants
      socket.to(roomId).emit('producer:created', {
        producerId: producer.id,
        userId,
        kind,
        timestamp: new Date()
      });

      socket.emit('producer:created', {
        producerId: producer.id,
        kind,
        timestamp: new Date()
      });

      this.logger.debug('Producer created', { userId, roomId, kind, producerId: producer.id });

    } catch (error) {
      this.logger.error('Producer create error', { error: error.message, userId: socket.data.userId });
      socket.emit('producer:error', { message: 'Failed to create producer', code: 'PRODUCER_CREATE_FAILED' });
    }
  }

  private async handleConsumerCreate(socket: any, data: any): Promise<void> {
    try {
      const { roomId, transportId, producerId, rtpCapabilities } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('consumer:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('consumer:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      const transport = participant.transport.recv;
      if (!transport || transport.id !== transportId) {
        socket.emit('consumer:error', { message: 'Transport not found', code: 'TRANSPORT_NOT_FOUND' });
        return;
      }

      // Check if router can consume
      if (!room.router.canConsume({ producerId, rtpCapabilities })) {
        socket.emit('consumer:error', { message: 'Cannot consume', code: 'CANNOT_CONSUME' });
        return;
      }

      // Create consumer
      const consumer = await transport.consume({
        producerId,
        rtpCapabilities,
        paused: true
      });

      // Store consumer
      participant.consumers.set(producerId, consumer);
      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      socket.emit('consumer:created', {
        consumerId: consumer.id,
        producerId,
        kind: consumer.kind,
        rtpParameters: consumer.rtpParameters,
        timestamp: new Date()
      });

      this.logger.debug('Consumer created', { userId, roomId, producerId, consumerId: consumer.id });

    } catch (error) {
      this.logger.error('Consumer create error', { error: error.message, userId: socket.data.userId });
      socket.emit('consumer:error', { message: 'Failed to create consumer', code: 'CONSUMER_CREATE_FAILED' });
    }
  }

  private async handleMediaToggle(socket: any, data: any): Promise<void> {
    try {
      const { roomId, kind, enabled } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) {
        socket.emit('media:error', { message: 'Room not found', code: 'ROOM_NOT_FOUND' });
        return;
      }

      const participant = room.participants.get(userId);
      if (!participant) {
        socket.emit('media:error', { message: 'Not in room', code: 'NOT_IN_ROOM' });
        return;
      }

      // Toggle producer
      const producer = kind === 'audio' ? participant.audioProducer : participant.videoProducer;
      if (producer) {
        if (enabled) {
          producer.resume();
        } else {
          producer.pause();
        }
      }

      // Update participant state
      if (kind === 'audio') {
        participant.isMuted = !enabled;
      } else {
        participant.isVideoEnabled = enabled;
      }

      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      // Notify other participants
      socket.to(roomId).emit('media:toggled', {
        userId,
        kind,
        enabled,
        timestamp: new Date()
      });

      this.logger.debug('Media toggled', { userId, roomId, kind, enabled });

    } catch (error) {
      this.logger.error('Media toggle error', { error: error.message, userId: socket.data.userId });
      socket.emit('media:error', { message: 'Failed to toggle media', code: 'MEDIA_TOGGLE_FAILED' });
    }
  }

  private async handleNetworkStats(socket: any, data: any): Promise<void> {
    try {
      const { roomId, stats } = data;
      const userId = socket.data.userId;

      const room = this.rooms.get(roomId);
      if (!room) return;

      const participant = room.participants.get(userId);
      if (!participant) return;

      // Update participant network stats
      participant.networkStats = stats;
      participant.lastSeen = new Date();
      participant.connectionQuality = this.calculateConnectionQuality(stats);

      room.participants.set(userId, participant);
      this.rooms.set(roomId, room);

      this.logger.debug('Network stats updated', { userId, roomId, stats });

    } catch (error) {
      this.logger.error('Network stats error', { error: error.message, userId: socket.data.userId });
    }
  }

  private async handleGetProducers(socket: any, data: any): Promise<void> {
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

      // Get all producers in the room
      const producers = [];
      for (const [participantUserId, roomParticipant] of room.participants.entries()) {
        if (participantUserId !== userId) {
          if (roomParticipant.audioProducer) {
            producers.push({
              producerId: roomParticipant.audioProducer.id,
              userId: participantUserId,
              kind: 'audio'
            });
          }
          if (roomParticipant.videoProducer) {
            producers.push({
              producerId: roomParticipant.videoProducer.id,
              userId: participantUserId,
              kind: 'video'
            });
          }
        }
      }

      socket.emit('room:producers', {
        producers,
        timestamp: new Date()
      });

    } catch (error) {
      this.logger.error('Get producers error', { error: error.message, userId: socket.data.userId });
      socket.emit('room:error', { message: 'Failed to get producers', code: 'GET_PRODUCERS_FAILED' });
    }
  }

  private async handleDisconnection(socket: any, reason: string): Promise<void> {
    const userId = socket.data.userId;
    this.logger.info('User disconnected from media server', { userId, reason });

    // Handle room cleanup
    for (const [roomId, room] of this.rooms.entries()) {
      const participant = room.participants.get(userId);
      if (participant) {
        await this.handleRoomLeave(socket, { roomId });
      }
    }
  }

  // Helper methods
  private getMediaCodecs(settings?: any): mediasoup.types.RtpCodecCapability[] {
    return [
      {
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
        parameters: {
          minptime: 10,
          useinbandfec: 1
        }
      },
      {
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        parameters: {}
      },
      {
        kind: 'video',
        mimeType: 'video/VP9',
        clockRate: 90000,
        parameters: {}
      },
      {
        kind: 'video',
        mimeType: 'video/H264',
        clockRate: 90000,
        parameters: {
          'packetization-mode': 1,
          'profile-level-id': '42e01f'
        }
      }
    ];
  }

  private getListenIps(): mediasoup.types.TransportListenIp[] {
    return [
      {
        ip: '0.0.0.0',
        announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1'
      }
    ];
  }

  private calculateConnectionQuality(stats: any): 'excellent' | 'good' | 'fair' | 'poor' {
    const { rtt, packetLoss, jitter } = stats;
    
    if (rtt < 50 && packetLoss < 1 && jitter < 10) return 'excellent';
    if (rtt < 100 && packetLoss < 3 && jitter < 20) return 'good';
    if (rtt < 200 && packetLoss < 5 && jitter < 50) return 'fair';
    return 'poor';
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Media Server Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        activeRooms: this.rooms.size,
        workers: this.workers.length,
        healthyWorkers: this.workers.filter(w => w.isHealthy).length
      });
    });

    // Get room statistics
    this.app.get('/rooms/:roomId/stats', authenticateToken, (req, res) => {
      const { roomId } = req.params;
      const room = this.rooms.get(roomId);
      
      if (!room) {
        return res.status(404).json({ error: 'Room not found' });
      }

      res.json({
        roomId,
        participantCount: room.participants.size,
        maxParticipants: room.maxParticipants,
        type: room.type,
        createdAt: room.createdAt,
        isActive: room.isActive
      });
    });
  }

  private setupCleanupTasks(): void {
    // Clean up inactive rooms every 5 minutes
    setInterval(() => {
      const now = Date.now();
      for (const [roomId, room] of this.rooms.entries()) {
        if (room.participants.size === 0 && now - room.createdAt.getTime() > 30 * 60 * 1000) { // 30 minutes
          room.router.close();
          this.rooms.delete(roomId);
          this.logger.info('Inactive media room cleaned up', { roomId });
        }
      }
    }, 5 * 60 * 1000);

    // Health check workers every 30 seconds
    setInterval(() => {
      for (const worker of this.workers) {
        worker.lastHealthCheck = new Date();
        // In production, you'd implement actual health checks
      }
    }, 30000);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3019;
    
    this.server.listen(port, () => {
      this.logger.info(`Media Server Service started on port ${port}`, {
        environment: this.config.environment,
        version: process.env.npm_package_version || '1.0.0',
        workers: this.workers.length
      });
    });

    // Graceful shutdown
    process.on('SIGTERM', () => {
      this.logger.info('SIGTERM received, shutting down gracefully');
      
      // Close all rooms
      for (const room of this.rooms.values()) {
        room.router.close();
      }
      
      // Close all workers
      for (const worker of this.workers) {
        worker.worker.close();
      }
      
      this.server.close(() => {
        process.exit(0);
      });
    });

    process.on('SIGINT', () => {
      this.logger.info('SIGINT received, shutting down gracefully');
      
      // Close all rooms
      for (const room of this.rooms.values()) {
        room.router.close();
      }
      
      // Close all workers
      for (const worker of this.workers) {
        worker.worker.close();
      }
      
      this.server.close(() => {
        process.exit(0);
      });
    });
  }
}

export default MediaServerService;
