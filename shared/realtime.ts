import { Server as SocketIOServer } from 'socket.io';
import { Server as HTTPServer } from 'http';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import JWTAuthService from './auth';

// Real-time event types
export enum RealtimeEvent {
  // Chat events
  MESSAGE_SENT = 'message:sent',
  MESSAGE_RECEIVED = 'message:received',
  MESSAGE_READ = 'message:read',
  TYPING_START = 'typing:start',
  TYPING_STOP = 'typing:stop',
  
  // Notification events
  NOTIFICATION_SENT = 'notification:sent',
  NOTIFICATION_READ = 'notification:read',
  
  // Post events
  POST_LIKED = 'post:liked',
  POST_UNLIKED = 'post:unliked',
  COMMENT_ADDED = 'comment:added',
  COMMENT_DELETED = 'comment:deleted',
  
  // User events
  USER_ONLINE = 'user:online',
  USER_OFFLINE = 'user:offline',
  USER_TYPING = 'user:typing',
  
  // System events
  CONNECTION_ESTABLISHED = 'connection:established',
  CONNECTION_ERROR = 'connection:error',
  HEARTBEAT = 'heartbeat'
}

// Socket user interface
interface SocketUser {
  id: string;
  email: string;
  name: string;
  role: string;
  permissions: string[];
  socketId: string;
  connectedAt: Date;
  lastSeen: Date;
}

// Message interface
interface RealtimeMessage {
  id: string;
  senderId: string;
  receiverId?: string;
  chatId?: string;
  content: string;
  type: 'text' | 'image' | 'video' | 'file';
  timestamp: Date;
  read: boolean;
  metadata?: any;
}

// Notification interface
interface RealtimeNotification {
  id: string;
  userId: string;
  type: 'like' | 'comment' | 'follow' | 'mention' | 'message';
  title: string;
  message: string;
  data?: any;
  timestamp: Date;
  read: boolean;
}

class RealtimeService {
  private io: SocketIOServer;
  private authService: JWTAuthService;
  private redis: Redis;
  private connectedUsers: Map<string, SocketUser> = new Map();
  private userSockets: Map<string, Set<string>> = new Map();
  private typingUsers: Map<string, Set<string>> = new Map();

  constructor(httpServer: HTTPServer, redis: Redis) {
    this.redis = redis;
    this.authService = new JWTAuthService();
    
    // Initialize Socket.IO server
    this.io = new SocketIOServer(httpServer, {
      cors: {
        origin: process.env.FRONTEND_URL || "http://localhost:3000",
        methods: ["GET", "POST"],
        credentials: true
      },
      transports: ['websocket', 'polling'],
      pingTimeout: 60000,
      pingInterval: 25000
    });

    // Setup Redis adapter for scaling
    this.setupRedisAdapter();
    
    // Setup authentication middleware
    this.setupAuthentication();
    
    // Setup event handlers
    this.setupEventHandlers();
    
    // Setup heartbeat
    this.setupHeartbeat();
  }

  private setupRedisAdapter(): void {
    const pubClient = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
    const subClient = pubClient.duplicate();
    
    this.io.adapter(createAdapter(pubClient, subClient));
  }

  private setupAuthentication(): void {
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.split(' ')[1];
        
        if (!token) {
          return next(new Error('Authentication token required'));
        }

        const payload = await this.authService.verifyAccessToken(token);
        
        if (!payload) {
          return next(new Error('Invalid authentication token'));
        }

        // Add user info to socket
        socket.userId = payload.userId;
        socket.userEmail = payload.email;
        socket.userRole = payload.role;
        socket.userPermissions = payload.permissions;

        next();
      } catch (error) {
        next(new Error('Authentication failed'));
      }
    });
  }

  private setupEventHandlers(): void {
    this.io.on('connection', (socket) => {
      this.handleConnection(socket);
      
      // Chat events
      socket.on(RealtimeEvent.MESSAGE_SENT, (data) => this.handleMessageSent(socket, data));
      socket.on(RealtimeEvent.MESSAGE_READ, (data) => this.handleMessageRead(socket, data));
      socket.on(RealtimeEvent.TYPING_START, (data) => this.handleTypingStart(socket, data));
      socket.on(RealtimeEvent.TYPING_STOP, (data) => this.handleTypingStop(socket, data));
      
      // Notification events
      socket.on(RealtimeEvent.NOTIFICATION_READ, (data) => this.handleNotificationRead(socket, data));
      
      // Post events
      socket.on(RealtimeEvent.POST_LIKED, (data) => this.handlePostLiked(socket, data));
      socket.on(RealtimeEvent.POST_UNLIKED, (data) => this.handlePostUnliked(socket, data));
      socket.on(RealtimeEvent.COMMENT_ADDED, (data) => this.handleCommentAdded(socket, data));
      
      // User events
      socket.on(RealtimeEvent.USER_ONLINE, () => this.handleUserOnline(socket));
      socket.on(RealtimeEvent.USER_OFFLINE, () => this.handleUserOffline(socket));
      
      // Disconnect
      socket.on('disconnect', () => this.handleDisconnect(socket));
    });
  }

  private handleConnection(socket: any): void {
    const user: SocketUser = {
      id: socket.userId,
      email: socket.userEmail,
      name: socket.userEmail.split('@')[0], // Extract name from email
      role: socket.userRole,
      permissions: socket.userPermissions,
      socketId: socket.id,
      connectedAt: new Date(),
      lastSeen: new Date()
    };

    // Store user connection
    this.connectedUsers.set(socket.id, user);
    
    if (!this.userSockets.has(user.id)) {
      this.userSockets.set(user.id, new Set());
    }
    this.userSockets.get(user.id)!.add(socket.id);

    // Join user to their personal room
    socket.join(`user:${user.id}`);
    
    // Join user to their chat rooms
    this.joinUserChatRooms(socket, user.id);

    // Emit connection established
    socket.emit(RealtimeEvent.CONNECTION_ESTABLISHED, {
      userId: user.id,
      connectedAt: user.connectedAt,
      serverTime: new Date()
    });

    // Notify contacts about user being online
    this.notifyContactsUserOnline(user.id);

    console.log(`User ${user.email} connected with socket ${socket.id}`);
  }

  private handleDisconnect(socket: any): void {
    const user = this.connectedUsers.get(socket.id);
    
    if (user) {
      // Remove socket from user's sockets
      const userSocketSet = this.userSockets.get(user.id);
      if (userSocketSet) {
        userSocketSet.delete(socket.id);
        
        // If no more sockets for this user, mark as offline
        if (userSocketSet.size === 0) {
          this.userSockets.delete(user.id);
          this.notifyContactsUserOffline(user.id);
        }
      }

      // Remove from connected users
      this.connectedUsers.delete(socket.id);
      
      // Remove from typing users
      this.removeUserFromTyping(user.id);

      console.log(`User ${user.email} disconnected from socket ${socket.id}`);
    }
  }

  // Chat message handling
  private async handleMessageSent(socket: any, data: any): Promise<void> {
    try {
      const message: RealtimeMessage = {
        id: data.id || this.generateMessageId(),
        senderId: socket.userId,
        receiverId: data.receiverId,
        chatId: data.chatId,
        content: data.content,
        type: data.type || 'text',
        timestamp: new Date(),
        read: false,
        metadata: data.metadata
      };

      // Validate message
      if (!this.validateMessage(message)) {
        socket.emit(RealtimeEvent.CONNECTION_ERROR, {
          error: 'Invalid message format',
          code: 'INVALID_MESSAGE'
        });
        return;
      }

      // Save message to database (implement your database logic)
      await this.saveMessage(message);

      // Emit to sender
      socket.emit(RealtimeEvent.MESSAGE_SENT, message);

      // Emit to receiver(s)
      if (message.receiverId) {
        this.emitToUser(message.receiverId, RealtimeEvent.MESSAGE_RECEIVED, message);
      } else if (message.chatId) {
        this.emitToChatRoom(message.chatId, RealtimeEvent.MESSAGE_RECEIVED, message, socket.userId);
      }

      // Send notification
      await this.sendMessageNotification(message);

    } catch (error) {
      socket.emit(RealtimeEvent.CONNECTION_ERROR, {
        error: 'Failed to send message',
        code: 'MESSAGE_SEND_FAILED'
      });
    }
  }

  private async handleMessageRead(socket: any, data: any): Promise<void> {
    try {
      const { messageId, chatId } = data;
      
      // Mark message as read in database
      await this.markMessageAsRead(messageId, socket.userId);
      
      // Emit read receipt to other participants
      if (chatId) {
        socket.to(`chat:${chatId}`).emit(RealtimeEvent.MESSAGE_READ, {
          messageId,
          readBy: socket.userId,
          readAt: new Date()
        });
      }

    } catch (error) {
      console.error('Error handling message read:', error);
    }
  }

  // Typing indicators
  private handleTypingStart(socket: any, data: any): void {
    const { chatId, receiverId } = data;
    
    if (chatId) {
      socket.to(`chat:${chatId}`).emit(RealtimeEvent.TYPING_START, {
        userId: socket.userId,
        chatId,
        timestamp: new Date()
      });
    } else if (receiverId) {
      this.emitToUser(receiverId, RealtimeEvent.TYPING_START, {
        userId: socket.userId,
        timestamp: new Date()
      });
    }
  }

  private handleTypingStop(socket: any, data: any): void {
    const { chatId, receiverId } = data;
    
    if (chatId) {
      socket.to(`chat:${chatId}`).emit(RealtimeEvent.TYPING_STOP, {
        userId: socket.userId,
        chatId,
        timestamp: new Date()
      });
    } else if (receiverId) {
      this.emitToUser(receiverId, RealtimeEvent.TYPING_STOP, {
        userId: socket.userId,
        timestamp: new Date()
      });
    }
  }

  // Notification handling
  private async handleNotificationRead(socket: any, data: any): Promise<void> {
    try {
      const { notificationId } = data;
      
      // Mark notification as read in database
      await this.markNotificationAsRead(notificationId, socket.userId);
      
      socket.emit(RealtimeEvent.NOTIFICATION_READ, {
        notificationId,
        readAt: new Date()
      });

    } catch (error) {
      console.error('Error handling notification read:', error);
    }
  }

  // Post interaction handling
  private async handlePostLiked(socket: any, data: any): Promise<void> {
    try {
      const { postId, postOwnerId } = data;
      
      // Save like to database
      await this.savePostLike(postId, socket.userId);
      
      // Emit to post owner
      if (postOwnerId !== socket.userId) {
        this.emitToUser(postOwnerId, RealtimeEvent.POST_LIKED, {
          postId,
          likedBy: socket.userId,
          timestamp: new Date()
        });
      }

    } catch (error) {
      console.error('Error handling post like:', error);
    }
  }

  private async handlePostUnliked(socket: any, data: any): Promise<void> {
    try {
      const { postId, postOwnerId } = data;
      
      // Remove like from database
      await this.removePostLike(postId, socket.userId);
      
      // Emit to post owner
      if (postOwnerId !== socket.userId) {
        this.emitToUser(postOwnerId, RealtimeEvent.POST_UNLIKED, {
          postId,
          unlikedBy: socket.userId,
          timestamp: new Date()
        });
      }

    } catch (error) {
      console.error('Error handling post unlike:', error);
    }
  }

  private async handleCommentAdded(socket: any, data: any): Promise<void> {
    try {
      const { postId, comment, postOwnerId } = data;
      
      // Save comment to database
      const savedComment = await this.saveComment(postId, socket.userId, comment);
      
      // Emit to post owner
      if (postOwnerId !== socket.userId) {
        this.emitToUser(postOwnerId, RealtimeEvent.COMMENT_ADDED, {
          postId,
          comment: savedComment,
          commentedBy: socket.userId,
          timestamp: new Date()
        });
      }

    } catch (error) {
      console.error('Error handling comment added:', error);
    }
  }

  // User status handling
  private handleUserOnline(socket: any): void {
    const user = this.connectedUsers.get(socket.id);
    if (user) {
      user.lastSeen = new Date();
      this.notifyContactsUserOnline(user.id);
    }
  }

  private handleUserOffline(socket: any): void {
    const user = this.connectedUsers.get(socket.id);
    if (user) {
      this.notifyContactsUserOffline(user.id);
    }
  }

  // Public methods for sending notifications
  async sendNotification(notification: RealtimeNotification): Promise<void> {
    this.emitToUser(notification.userId, RealtimeEvent.NOTIFICATION_SENT, notification);
  }

  async sendPostLikeNotification(postOwnerId: string, likerId: string, postId: string): Promise<void> {
    const notification: RealtimeNotification = {
      id: this.generateNotificationId(),
      userId: postOwnerId,
      type: 'like',
      title: 'New Like',
      message: 'Someone liked your post',
      data: { postId, likerId },
      timestamp: new Date(),
      read: false
    };

    await this.sendNotification(notification);
  }

  async sendCommentNotification(postOwnerId: string, commenterId: string, postId: string, comment: string): Promise<void> {
    const notification: RealtimeNotification = {
      id: this.generateNotificationId(),
      userId: postOwnerId,
      type: 'comment',
      title: 'New Comment',
      message: 'Someone commented on your post',
      data: { postId, commenterId, comment },
      timestamp: new Date(),
      read: false
    };

    await this.sendNotification(notification);
  }

  async sendFollowNotification(userId: string, followerId: string): Promise<void> {
    const notification: RealtimeNotification = {
      id: this.generateNotificationId(),
      userId,
      type: 'follow',
      title: 'New Follower',
      message: 'Someone started following you',
      data: { followerId },
      timestamp: new Date(),
      read: false
    };

    await this.sendNotification(notification);
  }

  // Utility methods
  private emitToUser(userId: string, event: string, data: any): void {
    const userSockets = this.userSockets.get(userId);
    if (userSockets) {
      userSockets.forEach(socketId => {
        this.io.to(socketId).emit(event, data);
      });
    }
  }

  private emitToChatRoom(chatId: string, event: string, data: any, excludeUserId?: string): void {
    if (excludeUserId) {
      this.io.to(`chat:${chatId}`).except(`user:${excludeUserId}`).emit(event, data);
    } else {
      this.io.to(`chat:${chatId}`).emit(event, data);
    }
  }

  private joinUserChatRooms(socket: any, userId: string): void {
    // Get user's chat rooms from database and join them
    // This is a placeholder - implement based on your chat room logic
    const chatRooms = this.getUserChatRooms(userId);
    chatRooms.forEach(chatId => {
      socket.join(`chat:${chatId}`);
    });
  }

  private getUserChatRooms(userId: string): string[] {
    // Implement to get user's chat rooms from database
    return [];
  }

  private notifyContactsUserOnline(userId: string): void {
    // Get user's contacts and notify them
    const contacts = this.getUserContacts(userId);
    contacts.forEach(contactId => {
      this.emitToUser(contactId, RealtimeEvent.USER_ONLINE, {
        userId,
        timestamp: new Date()
      });
    });
  }

  private notifyContactsUserOffline(userId: string): void {
    // Get user's contacts and notify them
    const contacts = this.getUserContacts(userId);
    contacts.forEach(contactId => {
      this.emitToUser(contactId, RealtimeEvent.USER_OFFLINE, {
        userId,
        timestamp: new Date()
      });
    });
  }

  private removeUserFromTyping(userId: string): void {
    this.typingUsers.forEach((users, chatId) => {
      users.delete(userId);
      if (users.size === 0) {
        this.typingUsers.delete(chatId);
      }
    });
  }

  private validateMessage(message: RealtimeMessage): boolean {
    return !!(message.senderId && message.content && message.type);
  }

  private generateMessageId(): string {
    return `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  private generateNotificationId(): string {
    return `notif_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  private setupHeartbeat(): void {
    setInterval(() => {
      this.io.emit(RealtimeEvent.HEARTBEAT, {
        timestamp: new Date(),
        serverTime: Date.now()
      });
    }, 30000); // Every 30 seconds
  }

  // Database methods (implement based on your database)
  private async saveMessage(message: RealtimeMessage): Promise<void> {
    // Implement message saving to database
    console.log('Saving message:', message);
  }

  private async markMessageAsRead(messageId: string, userId: string): Promise<void> {
    // Implement marking message as read
    console.log('Marking message as read:', messageId, userId);
  }

  private async markNotificationAsRead(notificationId: string, userId: string): Promise<void> {
    // Implement marking notification as read
    console.log('Marking notification as read:', notificationId, userId);
  }

  private async savePostLike(postId: string, userId: string): Promise<void> {
    // Implement saving post like
    console.log('Saving post like:', postId, userId);
  }

  private async removePostLike(postId: string, userId: string): Promise<void> {
    // Implement removing post like
    console.log('Removing post like:', postId, userId);
  }

  private async saveComment(postId: string, userId: string, comment: string): Promise<any> {
    // Implement saving comment
    console.log('Saving comment:', postId, userId, comment);
    return { id: 'comment_id', content: comment };
  }

  private async sendMessageNotification(message: RealtimeMessage): Promise<void> {
    if (message.receiverId) {
      const notification: RealtimeNotification = {
        id: this.generateNotificationId(),
        userId: message.receiverId,
        type: 'message',
        title: 'New Message',
        message: `You received a new message`,
        data: { messageId: message.id, senderId: message.senderId },
        timestamp: new Date(),
        read: false
      };

      await this.sendNotification(notification);
    }
  }

  private getUserContacts(userId: string): string[] {
    // Implement to get user's contacts from database
    return [];
  }

  // Get connected users count
  getConnectedUsersCount(): number {
    return this.connectedUsers.size;
  }

  // Get user connection status
  isUserOnline(userId: string): boolean {
    return this.userSockets.has(userId);
  }

  // Get user's last seen
  getUserLastSeen(userId: string): Date | null {
    const userSockets = this.userSockets.get(userId);
    if (userSockets && userSockets.size > 0) {
      const socketId = Array.from(userSockets)[0];
      const user = this.connectedUsers.get(socketId);
      return user?.lastSeen || null;
    }
    return null;
  }
}

export default RealtimeService;
