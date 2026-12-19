import express from 'express';
import { authenticateToken } from '../../shared/auth';
import { requirePermission, Permission } from '../../shared/rbac';
import { EncryptionService } from '../../shared/encryption';
import { GDPRComplianceService } from '../../shared/gdpr';
import { RealtimeService } from '../../shared/realtime';
import { SecurityMonitoringService } from '../../shared/security-monitoring';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';

// Group interfaces
interface VerifiedGroup {
  id: string;
  name: string;
  avatar: string;
  description: string;
  memberCount: number;
  activeMembers24h: number;
  messagesPerHour: number;
  lastActivity: string;
  isJoined: boolean;
  category: string;
  tags: string[];
  unreadCount: number;
  totalMessages: number;
  createdAt: string;
  admins: string[];
  isVerified: boolean;
  privacyLevel: 'public' | 'private' | 'restricted';
  rules: string[];
  maxMembers?: number;
}

interface GroupMessage {
  id: string;
  groupId: string;
  senderId: string;
  senderName: string;
  senderAvatar: string;
  content: string;
  timestamp: string;
  messageType: 'text' | 'image' | 'file' | 'poll' | 'live_video';
  isRead: boolean;
  reactions?: { emoji: string; count: number; users: string[] }[];
  replyTo?: string;
  isPinned?: boolean;
  isVerified?: boolean;
  encryptedContent?: string;
  autoDeleteAt?: string;
}

interface GroupMember {
  userId: string;
  groupId: string;
  role: 'member' | 'moderator' | 'admin' | 'owner';
  joinedAt: string;
  lastSeen: string;
  isActive: boolean;
  permissions: string[];
}

class GroupsService {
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
        service: 'Groups Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Group management routes
    this.app.get('/groups', authenticateToken, this.getGroups.bind(this));
    this.app.get('/groups/:groupId', authenticateToken, this.getGroup.bind(this));
    this.app.post('/groups/:groupId/join', authenticateToken, this.joinGroup.bind(this));
    this.app.delete('/groups/:groupId/leave', authenticateToken, this.leaveGroup.bind(this));
    this.app.get('/groups/:groupId/members', authenticateToken, this.getGroupMembers.bind(this));
    this.app.post('/groups/:groupId/members/:userId/promote', authenticateToken, this.promoteMember.bind(this));
    this.app.delete('/groups/:groupId/members/:userId', authenticateToken, this.removeMember.bind(this));

    // Group messaging routes
    this.app.get('/groups/:groupId/messages', authenticateToken, this.getGroupMessages.bind(this));
    this.app.post('/groups/:groupId/messages', authenticateToken, this.sendGroupMessage.bind(this));
    this.app.put('/groups/:groupId/messages/:messageId', authenticateToken, this.updateGroupMessage.bind(this));
    this.app.delete('/groups/:groupId/messages/:messageId', authenticateToken, this.deleteGroupMessage.bind(this));
    this.app.post('/groups/:groupId/messages/:messageId/react', authenticateToken, this.reactToMessage.bind(this));
    this.app.post('/groups/:groupId/messages/:messageId/pin', authenticateToken, this.pinMessage.bind(this));

    // Group settings routes
    this.app.put('/groups/:groupId/settings', authenticateToken, this.updateGroupSettings.bind(this));
    this.app.post('/groups/:groupId/rules', authenticateToken, this.addGroupRule.bind(this));
    this.app.delete('/groups/:groupId/rules/:ruleId', authenticateToken, this.removeGroupRule.bind(this));

    // Group analytics routes
    this.app.get('/groups/:groupId/analytics', authenticateToken, this.getGroupAnalytics.bind(this));
    this.app.get('/groups/:groupId/activity', authenticateToken, this.getGroupActivity.bind(this));

    // Live video routes
    this.app.post('/groups/:groupId/live/start', authenticateToken, this.startLiveVideo.bind(this));
    this.app.post('/groups/:groupId/live/end', authenticateToken, this.endLiveVideo.bind(this));
    this.app.get('/groups/:groupId/live/status', authenticateToken, this.getLiveStatus.bind(this));
  }

  // Get all verified groups
  private async getGroups(req: Request, res: Response): Promise<void> {
    try {
      const { category, sortBy, search, page = 1, limit = 20 } = req.query;
      const userId = req.user?.id;

      // Get groups from database with security filtering
      let query = this.db('verified_groups')
        .select('*')
        .where('is_active', true);

      // Apply filters
      if (category && category !== 'all') {
        query = query.where('category', category);
      }

      if (search) {
        query = query.where(function() {
          this.where('name', 'ilike', `%${search}%`)
            .orWhere('description', 'ilike', `%${search}%`)
            .orWhere('tags', '@>', JSON.stringify([search]));
        });
      }

      // Apply sorting
      switch (sortBy) {
        case 'trending':
          query = query.orderBy('messages_per_hour', 'desc');
          break;
        case 'members':
          query = query.orderBy('member_count', 'desc');
          break;
        case 'active':
          query = query.orderBy('active_members_24h', 'desc');
          break;
        case 'newest':
          query = query.orderBy('created_at', 'desc');
          break;
        default:
          query = query.orderBy('messages_per_hour', 'desc');
      }

      // Apply pagination
      const offset = (Number(page) - 1) * Number(limit);
      query = query.limit(Number(limit)).offset(offset);

      const groups = await query;

      // Check user's join status for each group
      const groupsWithJoinStatus = await Promise.all(
        groups.map(async (group) => {
          const isJoined = await this.checkUserJoinedGroup(userId, group.id);
          return {
            ...group,
            isJoined,
            unreadCount: isJoined ? await this.getUnreadCount(userId, group.id) : 0
          };
        })
      );

      // Encrypt sensitive data
      const encryptedGroups = groupsWithJoinStatus.map(group => 
        this.encryptionService.encryptPII(group)
      );

      res.json({
        success: true,
        data: encryptedGroups,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total: await this.getTotalGroupsCount(category, search)
        }
      });

    } catch (error) {
      console.error('Error getting groups:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch groups',
        code: 'GROUPS_FETCH_ERROR'
      });
    }
  }

  // Get specific group details
  private async getGroup(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const userId = req.user?.id;

      // Get group details
      const group = await this.db('verified_groups')
        .where('id', groupId)
        .where('is_active', true)
        .first();

      if (!group) {
        return res.status(404).json({
          success: false,
          error: 'Group not found',
          code: 'GROUP_NOT_FOUND'
        });
      }

      // Check if user is member
      const isJoined = await this.checkUserJoinedGroup(userId, groupId);
      const userRole = isJoined ? await this.getUserGroupRole(userId, groupId) : null;

      // Get group statistics
      const stats = await this.getGroupStats(groupId);

      const groupData = {
        ...group,
        isJoined,
        userRole,
        stats,
        unreadCount: isJoined ? await this.getUnreadCount(userId, groupId) : 0
      };

      // Encrypt sensitive data
      const encryptedGroup = this.encryptionService.encryptPII(groupData);

      res.json({
        success: true,
        data: encryptedGroup
      });

    } catch (error) {
      console.error('Error getting group:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch group',
        code: 'GROUP_FETCH_ERROR'
      });
    }
  }

  // Join a group
  private async joinGroup(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const userId = req.user?.id;

      // Check if group exists
      const group = await this.db('verified_groups')
        .where('id', groupId)
        .where('is_active', true)
        .first();

      if (!group) {
        return res.status(404).json({
          success: false,
          error: 'Group not found',
          code: 'GROUP_NOT_FOUND'
        });
      }

      // Check if user is already a member
      const existingMember = await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .first();

      if (existingMember) {
        return res.status(400).json({
          success: false,
          error: 'Already a member of this group',
          code: 'ALREADY_MEMBER'
        });
      }

      // Check group capacity
      if (group.max_members) {
        const currentMembers = await this.db('group_members')
          .where('group_id', groupId)
          .count('* as count')
          .first();

        if (currentMembers.count >= group.max_members) {
          return res.status(400).json({
            success: false,
            error: 'Group is at maximum capacity',
            code: 'GROUP_FULL'
          });
        }
      }

      // Add user to group
      await this.db('group_members').insert({
        id: uuidv4(),
        user_id: userId,
        group_id: groupId,
        role: 'member',
        joined_at: new Date(),
        last_seen: new Date(),
        is_active: true,
        permissions: ['read', 'send_message']
      });

      // Update group member count
      await this.db('verified_groups')
        .where('id', groupId)
        .increment('member_count', 1);

      // Send notification to group admins
      await this.notifyGroupAdmins(groupId, {
        type: 'new_member',
        message: `${req.user?.name} joined the group`,
        userId
      });

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'group_join', {
        groupId,
        timestamp: new Date()
      });

      res.json({
        success: true,
        message: 'Successfully joined group',
        data: {
          groupId,
          role: 'member',
          joinedAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error joining group:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to join group',
        code: 'JOIN_GROUP_ERROR'
      });
    }
  }

  // Leave a group
  private async leaveGroup(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const userId = req.user?.id;

      // Check if user is a member
      const member = await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .first();

      if (!member) {
        return res.status(400).json({
          success: false,
          error: 'Not a member of this group',
          code: 'NOT_MEMBER'
        });
      }

      // Don't allow owner to leave
      if (member.role === 'owner') {
        return res.status(400).json({
          success: false,
          error: 'Group owner cannot leave the group',
          code: 'OWNER_CANNOT_LEAVE'
        });
      }

      // Remove user from group
      await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .del();

      // Update group member count
      await this.db('verified_groups')
        .where('id', groupId)
        .decrement('member_count', 1);

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'group_leave', {
        groupId,
        timestamp: new Date()
      });

      res.json({
        success: true,
        message: 'Successfully left group'
      });

    } catch (error) {
      console.error('Error leaving group:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to leave group',
        code: 'LEAVE_GROUP_ERROR'
      });
    }
  }

  // Send group message
  private async sendGroupMessage(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const { content, messageType = 'text', replyTo, mediaUrl } = req.body;
      const userId = req.user?.id;

      // Check if user is a member
      const member = await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .first();

      if (!member) {
        return res.status(403).json({
          success: false,
          error: 'Not a member of this group',
          code: 'NOT_MEMBER'
        });
      }

      // Check permissions
      if (!member.permissions.includes('send_message')) {
        return res.status(403).json({
          success: false,
          error: 'No permission to send messages',
          code: 'NO_SEND_PERMISSION'
        });
      }

      // Encrypt message content
      const encryptedContent = this.encryptionService.encrypt(content);

      // Create message
      const messageId = uuidv4();
      const message = {
        id: messageId,
        group_id: groupId,
        sender_id: userId,
        content: encryptedContent,
        message_type: messageType,
        reply_to: replyTo,
        media_url: mediaUrl,
        created_at: new Date(),
        is_pinned: false,
        is_verified: req.user?.isVerified || false
      };

      await this.db('group_messages').insert(message);

      // Update group activity
      await this.db('verified_groups')
        .where('id', groupId)
        .update({
          last_activity: new Date(),
          messages_per_hour: this.db.raw('messages_per_hour + 1')
        });

      // Send real-time notification
      await this.realtimeService.sendGroupMessage({
        id: messageId,
        groupId,
        senderId: userId,
        content,
        messageType,
        timestamp: new Date(),
        senderName: req.user?.name,
        senderAvatar: req.user?.avatar
      });

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'group_message_sent', {
        groupId,
        messageId,
        timestamp: new Date()
      });

      res.json({
        success: true,
        message: 'Message sent successfully',
        data: {
          messageId,
          timestamp: new Date()
        }
      });

    } catch (error) {
      console.error('Error sending group message:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to send message',
        code: 'SEND_MESSAGE_ERROR'
      });
    }
  }

  // Get group messages
  private async getGroupMessages(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const { page = 1, limit = 50, before } = req.query;
      const userId = req.user?.id;

      // Check if user is a member
      const member = await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .first();

      if (!member) {
        return res.status(403).json({
          success: false,
          error: 'Not a member of this group',
          code: 'NOT_MEMBER'
        });
      }

      // Build query
      let query = this.db('group_messages')
        .select('gm.*', 'u.name as sender_name', 'u.avatar as sender_avatar', 'u.is_verified')
        .from('group_messages as gm')
        .join('users as u', 'gm.sender_id', 'u.id')
        .where('gm.group_id', groupId)
        .orderBy('gm.created_at', 'desc');

      // Apply pagination
      if (before) {
        query = query.where('gm.created_at', '<', before);
      }

      const offset = (Number(page) - 1) * Number(limit);
      query = query.limit(Number(limit)).offset(offset);

      const messages = await query;

      // Decrypt message content
      const decryptedMessages = messages.map(msg => ({
        ...msg,
        content: this.encryptionService.decrypt(msg.content)
      }));

      // Mark messages as read
      await this.markMessagesAsRead(userId, groupId, messages.map(m => m.id));

      res.json({
        success: true,
        data: decryptedMessages,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          hasMore: messages.length === Number(limit)
        }
      });

    } catch (error) {
      console.error('Error getting group messages:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch messages',
        code: 'FETCH_MESSAGES_ERROR'
      });
    }
  }

  // Start live video in group
  private async startLiveVideo(req: Request, res: Response): Promise<void> {
    try {
      const { groupId } = req.params;
      const { title, description } = req.body;
      const userId = req.user?.id;

      // Check if user is a member with live permission
      const member = await this.db('group_members')
        .where('user_id', userId)
        .where('group_id', groupId)
        .first();

      if (!member || !member.permissions.includes('live_video')) {
        return res.status(403).json({
          success: false,
          error: 'No permission to start live video',
          code: 'NO_LIVE_PERMISSION'
        });
      }

      // Check if there's already a live video
      const existingLive = await this.db('group_live_videos')
        .where('group_id', groupId)
        .where('status', 'live')
        .first();

      if (existingLive) {
        return res.status(400).json({
          success: false,
          error: 'Live video already in progress',
          code: 'LIVE_ALREADY_ACTIVE'
        });
      }

      // Create live video session
      const liveId = uuidv4();
      const liveVideo = {
        id: liveId,
        group_id: groupId,
        host_id: userId,
        title,
        description,
        status: 'live',
        started_at: new Date(),
        viewer_count: 0,
        stream_url: `rtmp://live.infliq.com/${liveId}`,
        hls_url: `https://live.infliq.com/${liveId}/playlist.m3u8`
      };

      await this.db('group_live_videos').insert(liveVideo);

      // Notify group members
      await this.realtimeService.sendGroupNotification(groupId, {
        type: 'live_started',
        message: `${req.user?.name} started a live video: ${title}`,
        data: { liveId, hostId: userId, title }
      });

      res.json({
        success: true,
        message: 'Live video started successfully',
        data: {
          liveId,
          streamUrl: liveVideo.stream_url,
          hlsUrl: liveVideo.hls_url
        }
      });

    } catch (error) {
      console.error('Error starting live video:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to start live video',
        code: 'START_LIVE_ERROR'
      });
    }
  }

  // Helper methods
  private async checkUserJoinedGroup(userId: string, groupId: string): Promise<boolean> {
    const member = await this.db('group_members')
      .where('user_id', userId)
      .where('group_id', groupId)
      .first();
    return !!member;
  }

  private async getUserGroupRole(userId: string, groupId: string): Promise<string | null> {
    const member = await this.db('group_members')
      .where('user_id', userId)
      .where('group_id', groupId)
      .first();
    return member?.role || null;
  }

  private async getUnreadCount(userId: string, groupId: string): Promise<number> {
    const lastRead = await this.db('group_message_reads')
      .where('user_id', userId)
      .where('group_id', groupId)
      .orderBy('last_read_at', 'desc')
      .first();

    if (!lastRead) return 0;

    const unreadCount = await this.db('group_messages')
      .where('group_id', groupId)
      .where('created_at', '>', lastRead.last_read_at)
      .count('* as count')
      .first();

    return unreadCount.count;
  }

  private async markMessagesAsRead(userId: string, groupId: string, messageIds: string[]): Promise<void> {
    await this.db('group_message_reads')
      .insert({
        user_id: userId,
        group_id: groupId,
        message_ids: messageIds,
        last_read_at: new Date()
      })
      .onConflict(['user_id', 'group_id'])
      .merge(['message_ids', 'last_read_at']);
  }

  private async getGroupStats(groupId: string): Promise<any> {
    const stats = await this.db('group_messages')
      .where('group_id', groupId)
      .select(
        this.db.raw('COUNT(*) as total_messages'),
        this.db.raw('COUNT(DISTINCT sender_id) as unique_senders'),
        this.db.raw('MAX(created_at) as last_message_at')
      )
      .first();

    return stats;
  }

  private async getTotalGroupsCount(category?: string, search?: string): Promise<number> {
    let query = this.db('verified_groups').where('is_active', true);

    if (category && category !== 'all') {
      query = query.where('category', category);
    }

    if (search) {
      query = query.where(function() {
        this.where('name', 'ilike', `%${search}%`)
          .orWhere('description', 'ilike', `%${search}%`);
      });
    }

    const result = await query.count('* as count').first();
    return result.count;
  }

  private async notifyGroupAdmins(groupId: string, notification: any): Promise<void> {
    const admins = await this.db('group_members')
      .where('group_id', groupId)
      .whereIn('role', ['admin', 'owner'])
      .select('user_id');

    for (const admin of admins) {
      await this.realtimeService.sendNotification({
        id: uuidv4(),
        userId: admin.user_id,
        type: 'group_notification',
        title: 'Group Update',
        message: notification.message,
        data: notification,
        timestamp: new Date(),
        read: false
      });
    }
  }

  public getApp(): express.Application {
    return this.app;
  }
}

export default GroupsService;
