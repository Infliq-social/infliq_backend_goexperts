import express from 'express';
import { authenticateToken } from '../../shared/auth';
import { requirePermission, Permission } from '../../shared/rbac';
import { EncryptionService } from '../../shared/encryption';
import { GDPRComplianceService } from '../../shared/gdpr';
import { RealtimeService } from '../../shared/realtime';
import { SecurityMonitoringService } from '../../shared/security-monitoring';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';

// Focus Mode interfaces
interface FocusMode {
  id: string;
  userId: string;
  name: string;
  icon: string;
  color: string;
  isActive: boolean;
  schedule?: {
    startTime?: string; // HH:MM format
    endTime?: string;   // HH:MM format
    days?: number[];    // 0-6 (Sunday-Saturday)
    timezone?: string;
  };
  settings: {
    blockNotifications: boolean;
    autoReply: boolean;
    autoReplyMessage?: string;
    showStatus: boolean;
    allowUrgentMessages: boolean;
    blockSocialMedia: boolean;
    blockEntertainment: boolean;
    allowWorkApps: boolean;
    allowFamilyContacts: boolean;
    customRules?: string[];
  };
  createdAt: string;
  updatedAt: string;
  lastActivated?: string;
  totalTimeActive: number; // in minutes
  encryptedSettings?: string;
}

interface AutoDeleteRule {
  id: string;
  userId: string;
  chatId?: string;
  messageType: 'all' | 'text' | 'image' | 'video' | 'file';
  duration: '1h' | '24h' | '7d' | '30d' | '1y';
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface MessageDeletionLog {
  id: string;
  userId: string;
  chatId: string;
  messageId: string;
  deletedAt: string;
  deletionReason: 'auto_delete' | 'manual' | 'focus_mode';
  ruleId?: string;
}

interface FocusModeActivity {
  id: string;
  userId: string;
  focusModeId: string;
  action: 'activated' | 'deactivated' | 'scheduled_activation' | 'scheduled_deactivation';
  timestamp: string;
  duration?: number; // in minutes
  metadata?: any;
}

class FocusModesService {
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
    this.startScheduledTasks();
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
        service: 'Focus Modes Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Focus modes CRUD routes
    this.app.get('/focus-modes', authenticateToken, this.getFocusModes.bind(this));
    this.app.get('/focus-modes/:modeId', authenticateToken, this.getFocusMode.bind(this));
    this.app.post('/focus-modes', authenticateToken, this.createFocusMode.bind(this));
    this.app.put('/focus-modes/:modeId', authenticateToken, this.updateFocusMode.bind(this));
    this.app.delete('/focus-modes/:modeId', authenticateToken, this.deleteFocusMode.bind(this));

    // Focus mode activation routes
    this.app.post('/focus-modes/:modeId/activate', authenticateToken, this.activateFocusMode.bind(this));
    this.app.post('/focus-modes/:modeId/deactivate', authenticateToken, this.deactivateFocusMode.bind(this));
    this.app.get('/focus-modes/active', authenticateToken, this.getActiveFocusMode.bind(this));

    // Auto-delete rules routes
    this.app.get('/auto-delete/rules', authenticateToken, this.getAutoDeleteRules.bind(this));
    this.app.post('/auto-delete/rules', authenticateToken, this.createAutoDeleteRule.bind(this));
    this.app.put('/auto-delete/rules/:ruleId', authenticateToken, this.updateAutoDeleteRule.bind(this));
    this.app.delete('/auto-delete/rules/:ruleId', authenticateToken, this.deleteAutoDeleteRule.bind(this));

    // Message deletion routes
    this.app.post('/auto-delete/execute', authenticateToken, this.executeAutoDelete.bind(this));
    this.app.get('/auto-delete/logs', authenticateToken, this.getDeletionLogs.bind(this));

    // Focus mode analytics routes
    this.app.get('/focus-modes/:modeId/analytics', authenticateToken, this.getFocusModeAnalytics.bind(this));
    this.app.get('/focus-modes/activity', authenticateToken, this.getFocusModeActivity.bind(this));

    // Default focus modes routes
    this.app.get('/focus-modes/defaults', authenticateToken, this.getDefaultFocusModes.bind(this));
    this.app.post('/focus-modes/defaults/:modeId/apply', authenticateToken, this.applyDefaultFocusMode.bind(this));

    // Schedule management routes
    this.app.post('/focus-modes/:modeId/schedule', authenticateToken, this.setFocusModeSchedule.bind(this));
    this.app.delete('/focus-modes/:modeId/schedule', authenticateToken, this.removeFocusModeSchedule.bind(this));
  }

  // Get user's focus modes
  private async getFocusModes(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;

      const focusModes = await this.db('focus_modes')
        .where('user_id', userId)
        .orderBy('created_at', 'desc');

      // Decrypt settings
      const decryptedModes = focusModes.map(mode => ({
        ...mode,
        settings: mode.encrypted_settings ? 
          JSON.parse(this.encryptionService.decrypt(mode.encrypted_settings)) : 
          mode.settings
      }));

      res.json({
        success: true,
        data: decryptedModes
      });

    } catch (error) {
      console.error('Error getting focus modes:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch focus modes',
        code: 'FOCUS_MODES_FETCH_ERROR'
      });
    }
  }

  // Create focus mode
  private async createFocusMode(req: Request, res: Response): Promise<void> {
    try {
      const {
        name,
        icon,
        color,
        schedule,
        settings
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!name || !settings) {
        return res.status(400).json({
          success: false,
          error: 'Name and settings are required',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Encrypt settings
      const encryptedSettings = this.encryptionService.encrypt(JSON.stringify(settings));

      // Create focus mode
      const modeId = uuidv4();
      const focusMode = {
        id: modeId,
        user_id: userId,
        name: this.encryptionService.encrypt(name),
        icon: icon || '⚙️',
        color: color || '#3B82F6',
        is_active: false,
        schedule: schedule ? JSON.stringify(schedule) : null,
        encrypted_settings: encryptedSettings,
        created_at: new Date(),
        updated_at: new Date(),
        last_activated: null,
        total_time_active: 0
      };

      await this.db('focus_modes').insert(focusMode);

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'focus_mode_created', {
        modeId,
        name,
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Focus mode created successfully',
        data: {
          modeId,
          name,
          settings,
          createdAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating focus mode:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create focus mode',
        code: 'CREATE_FOCUS_MODE_ERROR'
      });
    }
  }

  // Activate focus mode
  private async activateFocusMode(req: Request, res: Response): Promise<void> {
    try {
      const { modeId } = req.params;
      const userId = req.user?.id;

      // Get focus mode
      const focusMode = await this.db('focus_modes')
        .where('id', modeId)
        .where('user_id', userId)
        .first();

      if (!focusMode) {
        return res.status(404).json({
          success: false,
          error: 'Focus mode not found',
          code: 'FOCUS_MODE_NOT_FOUND'
        });
      }

      // Deactivate any currently active focus mode
      await this.db('focus_modes')
        .where('user_id', userId)
        .where('is_active', true)
        .update({ is_active: false });

      // Activate the selected focus mode
      await this.db('focus_modes')
        .where('id', modeId)
        .update({
          is_active: true,
          last_activated: new Date(),
          updated_at: new Date()
        });

      // Log activation activity
      await this.logFocusModeActivity(userId, modeId, 'activated');

      // Send real-time notification
      await this.realtimeService.sendNotification({
        id: uuidv4(),
        userId,
        type: 'focus_mode_activated',
        title: 'Focus Mode Activated',
        message: `Focus mode "${this.encryptionService.decrypt(focusMode.name)}" is now active`,
        data: { modeId, settings: JSON.parse(this.encryptionService.decrypt(focusMode.encrypted_settings)) },
        timestamp: new Date(),
        read: false
      });

      // Apply focus mode settings to user's active sessions
      await this.applyFocusModeSettings(userId, JSON.parse(this.encryptionService.decrypt(focusMode.encrypted_settings)));

      res.json({
        success: true,
        message: 'Focus mode activated successfully',
        data: {
          modeId,
          activatedAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error activating focus mode:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to activate focus mode',
        code: 'ACTIVATE_FOCUS_MODE_ERROR'
      });
    }
  }

  // Deactivate focus mode
  private async deactivateFocusMode(req: Request, res: Response): Promise<void> {
    try {
      const { modeId } = req.params;
      const userId = req.user?.id;

      // Get focus mode
      const focusMode = await this.db('focus_modes')
        .where('id', modeId)
        .where('user_id', userId)
        .where('is_active', true)
        .first();

      if (!focusMode) {
        return res.status(404).json({
          success: false,
          error: 'Focus mode not found or not active',
          code: 'FOCUS_MODE_NOT_ACTIVE'
        });
      }

      // Calculate time active
      const activationTime = new Date(focusMode.last_activated);
      const deactivationTime = new Date();
      const timeActive = Math.floor((deactivationTime.getTime() - activationTime.getTime()) / (1000 * 60));

      // Deactivate focus mode
      await this.db('focus_modes')
        .where('id', modeId)
        .update({
          is_active: false,
          total_time_active: focusMode.total_time_active + timeActive,
          updated_at: new Date()
        });

      // Log deactivation activity
      await this.logFocusModeActivity(userId, modeId, 'deactivated', timeActive);

      // Send real-time notification
      await this.realtimeService.sendNotification({
        id: uuidv4(),
        userId,
        type: 'focus_mode_deactivated',
        title: 'Focus Mode Deactivated',
        message: `Focus mode "${this.encryptionService.decrypt(focusMode.name)}" has been deactivated`,
        data: { modeId, timeActive },
        timestamp: new Date(),
        read: false
      });

      res.json({
        success: true,
        message: 'Focus mode deactivated successfully',
        data: {
          modeId,
          deactivatedAt: new Date(),
          timeActive
        }
      });

    } catch (error) {
      console.error('Error deactivating focus mode:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to deactivate focus mode',
        code: 'DEACTIVATE_FOCUS_MODE_ERROR'
      });
    }
  }

  // Create auto-delete rule
  private async createAutoDeleteRule(req: Request, res: Response): Promise<void> {
    try {
      const {
        chatId,
        messageType,
        duration
      } = req.body;
      const userId = req.user?.id;

      // Validate required fields
      if (!messageType || !duration) {
        return res.status(400).json({
          success: false,
          error: 'Message type and duration are required',
          code: 'MISSING_REQUIRED_FIELDS'
        });
      }

      // Create auto-delete rule
      const ruleId = uuidv4();
      const rule = {
        id: ruleId,
        user_id: userId,
        chat_id: chatId || null,
        message_type: messageType,
        duration: duration,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date()
      };

      await this.db('auto_delete_rules').insert(rule);

      // Log GDPR activity
      this.gdprService.logDataProcessingActivity(userId, 'auto_delete_rule_created', {
        ruleId,
        messageType,
        duration,
        timestamp: new Date()
      });

      res.status(201).json({
        success: true,
        message: 'Auto-delete rule created successfully',
        data: {
          ruleId,
          messageType,
          duration,
          createdAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error creating auto-delete rule:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create auto-delete rule',
        code: 'CREATE_AUTO_DELETE_RULE_ERROR'
      });
    }
  }

  // Execute auto-delete
  private async executeAutoDelete(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;

      // Get user's active auto-delete rules
      const rules = await this.db('auto_delete_rules')
        .where('user_id', userId)
        .where('is_active', true);

      let deletedCount = 0;

      for (const rule of rules) {
        // Calculate cutoff time based on duration
        const durationMap = {
          '1h': 60 * 60 * 1000,
          '24h': 24 * 60 * 60 * 1000,
          '7d': 7 * 24 * 60 * 60 * 1000,
          '30d': 30 * 24 * 60 * 60 * 1000,
          '1y': 365 * 24 * 60 * 60 * 1000
        };

        const cutoffTime = new Date(Date.now() - durationMap[rule.duration]);

        // Build query for messages to delete
        let query = this.db('messages')
          .where('created_at', '<', cutoffTime);

        if (rule.chat_id) {
          query = query.where('chat_id', rule.chat_id);
        }

        if (rule.message_type !== 'all') {
          query = query.where('message_type', rule.message_type);
        }

        const messagesToDelete = await query.select('id', 'chat_id');

        // Delete messages
        for (const message of messagesToDelete) {
          await this.db('messages')
            .where('id', message.id)
            .del();

          // Log deletion
          await this.db('message_deletion_logs').insert({
            id: uuidv4(),
            user_id: userId,
            chat_id: message.chat_id,
            message_id: message.id,
            deleted_at: new Date(),
            deletion_reason: 'auto_delete',
            rule_id: rule.id
          });

          deletedCount++;
        }
      }

      res.json({
        success: true,
        message: 'Auto-delete executed successfully',
        data: {
          deletedCount,
          executedAt: new Date()
        }
      });

    } catch (error) {
      console.error('Error executing auto-delete:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to execute auto-delete',
        code: 'EXECUTE_AUTO_DELETE_ERROR'
      });
    }
  }

  // Get default focus modes
  private async getDefaultFocusModes(req: Request, res: Response): Promise<void> {
    try {
      const defaultModes = [
        {
          id: 'driving',
          name: 'Driving Mode',
          icon: '🚗',
          color: '#10B981',
          description: 'Stay focused while driving',
          settings: {
            blockNotifications: true,
            autoReply: true,
            autoReplyMessage: "I'm currently driving and will respond when it's safe to do so.",
            showStatus: true,
            allowUrgentMessages: true,
            blockSocialMedia: true,
            blockEntertainment: true,
            allowWorkApps: false,
            allowFamilyContacts: true
          }
        },
        {
          id: 'sleep',
          name: 'Sleep Mode',
          icon: '🌙',
          color: '#3B82F6',
          description: 'Peaceful sleep without interruptions',
          settings: {
            blockNotifications: true,
            autoReply: true,
            autoReplyMessage: "I'm currently sleeping. Your message will be delivered at 8:00 AM.",
            showStatus: true,
            allowUrgentMessages: true,
            blockSocialMedia: true,
            blockEntertainment: true,
            allowWorkApps: false,
            allowFamilyContacts: true
          }
        },
        {
          id: 'work',
          name: 'Work Mode',
          icon: '💼',
          color: '#F59E0B',
          description: 'Focus on work tasks',
          settings: {
            blockNotifications: false,
            autoReply: true,
            autoReplyMessage: "I'm currently at work and will respond during breaks.",
            showStatus: true,
            allowUrgentMessages: true,
            blockSocialMedia: true,
            blockEntertainment: true,
            allowWorkApps: true,
            allowFamilyContacts: true
          }
        },
        {
          id: 'study',
          name: 'Study Mode',
          icon: '📚',
          color: '#8B5CF6',
          description: 'Concentrate on learning',
          settings: {
            blockNotifications: true,
            autoReply: true,
            autoReplyMessage: "I'm currently studying and will respond later.",
            showStatus: true,
            allowUrgentMessages: false,
            blockSocialMedia: true,
            blockEntertainment: true,
            allowWorkApps: false,
            allowFamilyContacts: false
          }
        }
      ];

      res.json({
        success: true,
        data: defaultModes
      });

    } catch (error) {
      console.error('Error getting default focus modes:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch default focus modes',
        code: 'DEFAULT_FOCUS_MODES_ERROR'
      });
    }
  }

  // Helper methods
  private async logFocusModeActivity(userId: string, modeId: string, action: string, duration?: number): Promise<void> {
    await this.db('focus_mode_activities').insert({
      id: uuidv4(),
      user_id: userId,
      focus_mode_id: modeId,
      action,
      timestamp: new Date(),
      duration,
      metadata: JSON.stringify({})
    });
  }

  private async applyFocusModeSettings(userId: string, settings: any): Promise<void> {
    // Apply focus mode settings to user's active sessions
    // This would integrate with the chat service to block notifications, etc.
    
    if (settings.blockNotifications) {
      await this.db('user_sessions')
        .where('user_id', userId)
        .where('is_active', true)
        .update({ notifications_blocked: true });
    }

    if (settings.autoReply) {
      await this.db('user_sessions')
        .where('user_id', userId)
        .where('is_active', true)
        .update({ 
          auto_reply_enabled: true,
          auto_reply_message: settings.autoReplyMessage
        });
    }
  }

  private startScheduledTasks(): void {
    // Check for scheduled focus mode activations every minute
    setInterval(async () => {
      await this.checkScheduledActivations();
    }, 60000);

    // Execute auto-delete every hour
    setInterval(async () => {
      await this.executeScheduledAutoDelete();
    }, 3600000);
  }

  private async checkScheduledActivations(): Promise<void> {
    const now = new Date();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const currentDay = now.getDay();

    const scheduledModes = await this.db('focus_modes')
      .whereNotNull('schedule')
      .where('is_active', false);

    for (const mode of scheduledModes) {
      const schedule = JSON.parse(mode.schedule);
      
      if (schedule.days && schedule.days.includes(currentDay)) {
        if (schedule.startTime) {
          const [startHour, startMinute] = schedule.startTime.split(':').map(Number);
          if (currentHour === startHour && currentMinute === startMinute) {
            await this.activateFocusMode({ params: { modeId: mode.id } } as any, {} as any);
          }
        }
        
        if (schedule.endTime) {
          const [endHour, endMinute] = schedule.endTime.split(':').map(Number);
          if (currentHour === endHour && currentMinute === endMinute) {
            await this.deactivateFocusMode({ params: { modeId: mode.id } } as any, {} as any);
          }
        }
      }
    }
  }

  private async executeScheduledAutoDelete(): Promise<void> {
    // This would be called by a cron job or scheduled task
    // Implementation would be similar to executeAutoDelete but for all users
  }

  public getApp(): express.Application {
    return this.app;
  }
}

export default FocusModesService;
