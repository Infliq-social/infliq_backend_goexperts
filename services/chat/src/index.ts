import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { createServer } from 'http';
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
import { ServiceConfig, Chat, Message, PaginatedResponse } from '../../../shared/types';

class ChatService {
  private app: express.Application;
  private server: any;
  private io: SocketIOServer;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.server = createServer(this.app);
    this.io = new SocketIOServer(this.server, {
      cors: {
        origin: true,
        methods: ['GET', 'POST'],
        credentials: true
      }
    });
    
    this.config = config;
    this.logger = Logger.getInstance('Chat-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupSocketHandlers();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Chat-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Chat Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Chat routes
    this.app.get('/chats', authenticateToken, this.getChats.bind(this));
    this.app.post('/create', authenticateToken, this.createChat.bind(this));
    this.app.get('/:chatId', authenticateToken, this.getChat.bind(this));
    this.app.put('/:chatId', authenticateToken, this.updateChat.bind(this));
    this.app.delete('/:chatId', authenticateToken, this.deleteChat.bind(this));
    
    // Message routes
    this.app.get('/:chatId/messages', authenticateToken, this.getMessages.bind(this));
    this.app.post('/:chatId/messages', authenticateToken, this.sendMessage.bind(this));
    this.app.put('/:chatId/messages/:messageId', authenticateToken, this.updateMessage.bind(this));
    this.app.delete('/:chatId/messages/:messageId', authenticateToken, this.deleteMessage.bind(this));
    
    // Chat participants
    this.app.get('/:chatId/participants', authenticateToken, this.getParticipants.bind(this));
    this.app.post('/:chatId/participants', authenticateToken, this.addParticipant.bind(this));
    this.app.delete('/:chatId/participants/:userId', authenticateToken, this.removeParticipant.bind(this));
    
    // Message status
    this.app.post('/:chatId/messages/:messageId/read', authenticateToken, this.markMessageAsRead.bind(this));
    this.app.post('/:chatId/read-all', authenticateToken, this.markAllMessagesAsRead.bind(this));
    
    // Typing indicators
    this.app.post('/:chatId/typing', authenticateToken, this.setTypingStatus.bind(this));
  }

  private setupSocketHandlers(): void {
    // Authentication middleware for Socket.IO
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token;
        if (!token) {
          return next(new Error('Authentication error'));
        }

        // Local mock login tokens are not JWTs and trust the query userId, so they need an explicit dev opt-in.
        const allowDevTokens = process.env['ALLOW_DEV_TOKENS'] === 'true' && process.env['NODE_ENV'] !== 'production';
        if (allowDevTokens && typeof token === 'string' && token.startsWith('mock-token-')) {
          const queryUserId = socket.handshake.query.userId;
          socket.userId = typeof queryUserId === 'string' && queryUserId ? queryUserId : 'mock-user';
          socket.username = 'mock-user';
          return next();
        }

        // Verify JWT token
        const jwt = require('jsonwebtoken');
        const secret = process.env['JWT_SECRET'];
        if (!secret) {
          this.logger.error('JWT_SECRET is not configured; rejecting socket authentication');
          return next(new Error('Authentication error'));
        }
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
        if (!decoded?.userId) {
          return next(new Error('Authentication error'));
        }
        
        socket.userId = decoded.userId;
        socket.username = decoded.username;
        next();
      } catch (error) {
        next(new Error('Authentication error'));
      }
    });

    this.io.on('connection', (socket) => {
      this.logger.info('User connected', { userId: socket.userId, socketId: socket.id });

      // Join user to their personal room
      socket.join(`user:${socket.userId}`);

      // Join user to their chat rooms
      this.joinUserToChats(socket);

      // Handle joining a chat
      socket.on('join_chat', (chatId) => {
        socket.join(`chat:${chatId}`);
        this.logger.info('User joined chat', { userId: socket.userId, chatId });
      });

      // Handle leaving a chat
      socket.on('leave_chat', (chatId) => {
        socket.leave(`chat:${chatId}`);
        this.logger.info('User left chat', { userId: socket.userId, chatId });
      });

      // Handle sending messages
      socket.on('send_message', async (data) => {
        try {
          const { chatId, text, replyToId } = data;
          
          // Create message
          const message = await this.createMessage(socket.userId, chatId, text, replyToId);
          
          // Broadcast to chat participants
          socket.to(`chat:${chatId}`).emit('new_message', message);
          
          // Update last message in chat
          await this.updateChatLastMessage(chatId, message);
          
          this.logger.info('Message sent', { 
            messageId: message.id, 
            chatId, 
            userId: socket.userId 
          });
        } catch (error) {
          socket.emit('error', { message: 'Failed to send message' });
          this.logger.error('Send message error', { error: error.message, userId: socket.userId });
        }
      });

      // Handle typing indicators
      socket.on('typing_start', (data) => {
        const { chatId } = data;
        socket.to(`chat:${chatId}`).emit('user_typing', {
          userId: socket.userId,
          username: socket.username,
          chatId
        });
      });

      socket.on('typing_stop', (data) => {
        const { chatId } = data;
        socket.to(`chat:${chatId}`).emit('user_stopped_typing', {
          userId: socket.userId,
          chatId
        });
      });

      // Handle message read status
      socket.on('mark_read', async (data) => {
        try {
          const { chatId, messageId } = data;
          await this.markMessageAsReadSocket(socket.userId, chatId, messageId);
          
          // Notify other participants
          socket.to(`chat:${chatId}`).emit('message_read', {
            messageId,
            userId: socket.userId,
            chatId
          });
        } catch (error) {
          this.logger.error('Mark read error', { error: error.message, userId: socket.userId });
        }
      });

      // Handle disconnection
      socket.on('disconnect', () => {
        this.logger.info('User disconnected', { userId: socket.userId, socketId: socket.id });
        
        // Update user online status
        this.updateUserOnlineStatus(socket.userId, false);
      });
    });
  }

  private async getChats(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Check cache first
      const cacheKey = `chats:${userId}`;
      const cachedChats = await this.redis.get(cacheKey);
      
      if (cachedChats) {
        res.json(JSON.parse(cachedChats));
        return;
      }

      // Get user's chats
      const chats = await this.db('chat_participants')
        .join('chats', 'chat_participants.chat_id', 'chats.id')
        .leftJoin('messages', 'chats.last_message_id', 'messages.id')
        .leftJoin('users as last_message_user', 'messages.user_id', 'last_message_user.id')
        .where('chat_participants.user_id', userId)
        .select(
          'chats.*',
          'messages.text as last_message_text',
          'messages.created_at as last_message_time',
          'last_message_user.username as last_message_username',
          'last_message_user.name as last_message_name'
        )
        .orderBy('chats.updated_at', 'desc');

      // Get participants for each chat
      const chatsWithParticipants = await Promise.all(
        chats.map(async (chat: any) => {
          const participants = await this.db('chat_participants')
            .join('users', 'chat_participants.user_id', 'users.id')
            .where('chat_participants.chat_id', chat.id)
            .select('users.id', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');

          // Get unread count
          const unreadCount = await this.db('messages')
            .where('chat_id', chat.id)
            .where('user_id', '!=', userId)
            .whereNotExists(function() {
              this.select('*')
                .from('message_reads')
                .whereRaw('message_reads.message_id = messages.id')
                .where('message_reads.user_id', userId);
            })
            .count('* as count')
            .first();

          return {
            id: chat.id,
            participants: participants.map((p: any) => ({
              id: p.id,
              username: p.username,
              name: p.name,
              avatar: p.avatar,
              isVerified: p.is_verified
            })),
            type: chat.type,
            name: chat.name,
            avatar: chat.avatar,
            lastMessage: chat.last_message_text ? {
              text: chat.last_message_text,
              user: {
                id: chat.last_message_user_id,
                username: chat.last_message_username,
                name: chat.last_message_name
              },
              createdAt: chat.last_message_time
            } : null,
            unreadCount: parseInt(unreadCount.count as string),
            createdAt: chat.created_at,
            updatedAt: chat.updated_at
          };
        })
      );

      // Cache chats
      await this.redis.set(cacheKey, JSON.stringify(chatsWithParticipants), 300);

      res.json(chatsWithParticipants);

    } catch (error) {
      this.logger.error('Get chats error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async createChat(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { participantId, type = 'direct' } = req.body;

      if (!participantId) {
        throw new CustomError('Participant ID is required', 400, 'MISSING_PARTICIPANT');
      }

      if (type === 'direct') {
        // Check if direct chat already exists
        const existingChat = await this.db.raw(`
          SELECT c.id
          FROM chats c
          JOIN chat_participants cp1 ON c.id = cp1.chat_id
          JOIN chat_participants cp2 ON c.id = cp2.chat_id
          WHERE c.type = 'direct'
          AND cp1.user_id = ? AND cp2.user_id = ?
          AND cp1.user_id != cp2.user_id
        `, [userId, participantId]);

        if (existingChat.rows.length > 0) {
          res.json({ id: existingChat.rows[0].id, message: 'Chat already exists' });
          return;
        }
      }

      // Create chat
      const [chat] = await this.db('chats')
        .insert({
          type,
          name: type === 'group' ? req.body.name : null,
          avatar: type === 'group' ? req.body.avatar : null
        })
        .returning('*');

      // Add participants
      await this.db('chat_participants').insert([
        { chat_id: chat.id, user_id: userId },
        { chat_id: chat.id, user_id: participantId }
      ]);

      // Get participants
      const participants = await this.db('chat_participants')
        .join('users', 'chat_participants.user_id', 'users.id')
        .where('chat_participants.chat_id', chat.id)
        .select('users.id', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');

      const response = {
        id: chat.id,
        participants: participants.map((p: any) => ({
          id: p.id,
          username: p.username,
          name: p.name,
          avatar: p.avatar,
          isVerified: p.is_verified
        })),
        type: chat.type,
        name: chat.name,
        avatar: chat.avatar,
        lastMessage: null,
        unreadCount: 0,
        createdAt: chat.created_at,
        updatedAt: chat.updated_at
      };

      // Clear user chats cache
      await this.clearUserChatsCache(userId);
      await this.clearUserChatsCache(participantId);

      // Notify participants
      this.io.to(`user:${userId}`).emit('chat_created', response);
      this.io.to(`user:${participantId}`).emit('chat_created', response);

      this.logger.info('Chat created', { chatId: chat.id, userId, participantId });
      res.json(response);

    } catch (error) {
      this.logger.error('Create chat error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getChat(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Get chat details
      const chat = await this.db('chats')
        .where({ id: chatId })
        .first();

      if (!chat) {
        throw new CustomError('Chat not found', 404, 'CHAT_NOT_FOUND');
      }

      // Get participants
      const participants = await this.db('chat_participants')
        .join('users', 'chat_participants.user_id', 'users.id')
        .where('chat_participants.chat_id', chatId)
        .select('users.id', 'users.username', 'users.name', 'users.avatar', 'users.is_verified');

      const response = {
        id: chat.id,
        participants: participants.map((p: any) => ({
          id: p.id,
          username: p.username,
          name: p.name,
          avatar: p.avatar,
          isVerified: p.is_verified
        })),
        type: chat.type,
        name: chat.name,
        avatar: chat.avatar,
        createdAt: chat.created_at,
        updatedAt: chat.updated_at
      };

      res.json(response);

    } catch (error) {
      this.logger.error('Get chat error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async updateChat(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;
      const { name, avatar } = req.body;

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Update chat
      const [updatedChat] = await this.db('chats')
        .where({ id: chatId })
        .update({
          name: name || null,
          avatar: avatar || null,
          updated_at: new Date()
        })
        .returning('*');

      // Clear participants' chat cache
      const participants = await this.db('chat_participants')
        .where('chat_id', chatId)
        .select('user_id');

      for (const participant of participants) {
        await this.clearUserChatsCache(participant.user_id);
      }

      // Notify participants
      this.io.to(`chat:${chatId}`).emit('chat_updated', updatedChat);

      this.logger.info('Chat updated', { chatId, userId });
      res.json(updatedChat);

    } catch (error) {
      this.logger.error('Update chat error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async deleteChat(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Get all participants before deletion
      const participants = await this.db('chat_participants')
        .where('chat_id', chatId)
        .select('user_id');

      // Start transaction
      await this.db.transaction(async (trx) => {
        // Delete messages
        await trx('messages').where('chat_id', chatId).del();
        
        // Delete participants
        await trx('chat_participants').where('chat_id', chatId).del();
        
        // Delete chat
        await trx('chats').where('id', chatId).del();
      });

      // Clear participants' chat cache
      for (const participant of participants) {
        await this.clearUserChatsCache(participant.user_id);
      }

      // Notify participants
      this.io.to(`chat:${chatId}`).emit('chat_deleted', { chatId });

      this.logger.info('Chat deleted', { chatId, userId });
      res.json({ success: true, message: 'Chat deleted successfully' });

    } catch (error) {
      this.logger.error('Delete chat error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async getMessages(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Check cache first
      const cacheKey = `messages:${chatId}:${page}:${limit}`;
      const cachedMessages = await this.redis.get(cacheKey);
      
      if (cachedMessages) {
        res.json(JSON.parse(cachedMessages));
        return;
      }

      // Get messages
      const messages = await this.db('messages')
        .join('users', 'messages.user_id', 'users.id')
        .leftJoin('messages as reply_to', 'messages.reply_to_id', 'reply_to.id')
        .leftJoin('users as reply_user', 'reply_to.user_id', 'reply_user.id')
        .where('messages.chat_id', chatId)
        .select(
          'messages.*',
          'users.username', 'users.name', 'users.avatar', 'users.is_verified',
          'reply_to.text as reply_text',
          'reply_user.username as reply_username'
        )
        .orderBy('messages.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      const totalCount = await this.db('messages')
        .where('chat_id', chatId)
        .count('* as count')
        .first();

      const total = parseInt(totalCount.count as string);

      // Format messages
      const formattedMessages = messages.map((message: any) => ({
        id: message.id,
        chatId: message.chat_id,
        userId: message.user_id,
        user: {
          id: message.user_id,
          username: message.username,
          name: message.name,
          avatar: message.avatar,
          isVerified: message.is_verified
        },
        text: message.text,
        createdAt: message.created_at,
        updatedAt: message.updated_at,
        media: message.media ? JSON.parse(message.media) : null,
        replyTo: message.reply_to_id ? {
          id: message.reply_to_id,
          text: message.reply_text,
          user: {
            username: message.reply_username
          }
        } : null,
        isRead: false // Will be determined by client
      }));

      const response: PaginatedResponse<Message> = {
        data: formattedMessages.reverse(), // Reverse to show oldest first
        pagination: paginate(page, limit, total)
      };

      // Cache messages
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get messages error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async sendMessage(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;
      const { text, replyToId } = req.body;

      if (!text) {
        throw new CustomError('Message text is required', 400, 'MISSING_TEXT');
      }

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Create message
      const message = await this.createMessage(userId, chatId, text, replyToId);

      // Update chat last message
      await this.updateChatLastMessage(chatId, message);

      // Clear cache
      await this.clearMessagesCache(chatId);

      // Notify participants via Socket.IO
      this.io.to(`chat:${chatId}`).emit('new_message', message);

      this.logger.info('Message sent', { messageId: message.id, chatId, userId });
      res.json(message);

    } catch (error) {
      this.logger.error('Send message error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async updateMessage(_req: express.Request, res: express.Response): Promise<void> {
    res.status(501).json({ message: 'Updating messages is not available' });
  }

  private async deleteMessage(_req: express.Request, res: express.Response): Promise<void> {
    res.status(501).json({ message: 'Deleting messages is not available' });
  }

  private async getParticipants(_req: express.Request, res: express.Response): Promise<void> {
    res.status(501).json({ message: 'Listing participants is not available' });
  }

  private async addParticipant(_req: express.Request, res: express.Response): Promise<void> {
    res.status(501).json({ message: 'Adding participants is not available' });
  }

  private async removeParticipant(_req: express.Request, res: express.Response): Promise<void> {
    res.status(501).json({ message: 'Removing participants is not available' });
  }

  private async createMessage(userId: string, chatId: string, text: string, replyToId?: string): Promise<Message> {
    const [message] = await this.db('messages')
      .insert({
        chat_id: chatId,
        user_id: userId,
        text,
        reply_to_id: replyToId || null
      })
      .returning('*');

    // Get user data
    const user = await this.db('users')
      .where({ id: userId })
      .first();

    return {
      id: message.id,
      chatId: message.chat_id,
      userId: message.user_id,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        avatar: user.avatar,
        isVerified: user.is_verified
      },
      text: message.text,
      createdAt: message.created_at,
      updatedAt: message.updated_at,
      media: message.media ? JSON.parse(message.media) : null,
      replyTo: message.reply_to_id ? {
        id: message.reply_to_id,
        text: '', // Will be populated if needed
        user: {
          username: ''
        }
      } : null,
      isRead: false
    };
  }

  private async updateChatLastMessage(chatId: string, message: Message): Promise<void> {
    await this.db('chats')
      .where({ id: chatId })
      .update({
        last_message_id: message.id,
        updated_at: new Date()
      });
  }

  private async markMessageAsRead(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId, messageId } = req.params;
      const userId = req.user!.userId;

      await this.markMessageAsReadSocket(userId, chatId, messageId);

      res.json({ success: true, message: 'Message marked as read' });

    } catch (error) {
      this.logger.error('Mark message as read error', { error: error.message, messageId: req.params.messageId });
      throw error;
    }
  }

  private async markMessageAsReadSocket(userId: string, chatId: string, messageId: string): Promise<void> {
    // Check if message exists and user is participant
    const message = await this.db('messages')
      .join('chat_participants', 'messages.chat_id', 'chat_participants.chat_id')
      .where('messages.id', messageId)
      .where('messages.chat_id', chatId)
      .where('chat_participants.user_id', userId)
      .first();

    if (!message) {
      throw new CustomError('Message not found or not authorized', 404, 'MESSAGE_NOT_FOUND');
    }

    // Mark as read
    await this.db('message_reads')
      .insert({
        message_id: messageId,
        user_id: userId,
        read_at: new Date()
      })
      .onConflict(['message_id', 'user_id'])
      .ignore();
  }

  private async markAllMessagesAsRead(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;

      // Get all unread messages in chat
      const unreadMessages = await this.db('messages')
        .where('chat_id', chatId)
        .where('user_id', '!=', userId)
        .whereNotExists(function() {
          this.select('*')
            .from('message_reads')
            .whereRaw('message_reads.message_id = messages.id')
            .where('message_reads.user_id', userId);
        })
        .select('id');

      // Mark all as read
      if (unreadMessages.length > 0) {
        const readRecords = unreadMessages.map((msg: any) => ({
          message_id: msg.id,
          user_id: userId,
          read_at: new Date()
        }));

        await this.db('message_reads')
          .insert(readRecords)
          .onConflict(['message_id', 'user_id'])
          .ignore();
      }

      // Clear cache
      await this.clearMessagesCache(chatId);
      await this.clearUserChatsCache(userId);

      res.json({ success: true, message: 'All messages marked as read' });

    } catch (error) {
      this.logger.error('Mark all messages as read error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async setTypingStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { chatId } = req.params;
      const userId = req.user!.userId;
      const { isTyping } = req.body;

      // Check if user is participant
      const participant = await this.db('chat_participants')
        .where({ chat_id: chatId, user_id: userId })
        .first();

      if (!participant) {
        throw new CustomError('Chat not found or not authorized', 404, 'CHAT_NOT_FOUND');
      }

      // Notify other participants via Socket.IO
      this.io.to(`chat:${chatId}`).emit('user_typing', {
        userId,
        chatId,
        isTyping
      });

      res.json({ success: true });

    } catch (error) {
      this.logger.error('Set typing status error', { error: error.message, chatId: req.params.chatId });
      throw error;
    }
  }

  private async joinUserToChats(socket: any): Promise<void> {
    try {
      const chats = await this.db('chat_participants')
        .where('user_id', socket.userId)
        .select('chat_id');

      for (const chat of chats) {
        socket.join(`chat:${chat.chat_id}`);
      }
    } catch (error) {
      this.logger.error('Join user to chats error', { error: error.message, userId: socket.userId });
    }
  }

  private async updateUserOnlineStatus(userId: string, isOnline: boolean): Promise<void> {
    try {
      await this.db('users')
        .where({ id: userId })
        .update({
          is_online: isOnline,
          last_seen: new Date()
        });

      // Notify contacts
      this.io.to(`user:${userId}`).emit('user_status_changed', {
        userId,
        isOnline,
        lastSeen: new Date()
      });
    } catch (error) {
      this.logger.error('Update user online status error', { error: error.message, userId });
    }
  }

  private async clearUserChatsCache(userId: string): Promise<void> {
    const keys = await this.redis.getClient().keys(`chats:${userId}*`);
    if (keys.length > 0) {
      await this.redis.getClient().del(...keys);
    }
  }

  private async clearMessagesCache(chatId: string): Promise<void> {
    const keys = await this.redis.getClient().keys(`messages:${chatId}:*`);
    if (keys.length > 0) {
      await this.redis.getClient().del(...keys);
    }
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3005;
    
    this.server.listen(port, '0.0.0.0', () => {
      this.logger.info(`Chat Service started on port ${port}`, {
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

export default ChatService;
