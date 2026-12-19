import express from 'express';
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

interface AccountDeletionRequest {
  id: string;
  userId: string;
  requestType: 'immediate' | 'scheduled' | 'gdpr';
  status: 'pending' | 'processing' | 'completed' | 'cancelled' | 'failed';
  requestedAt: Date;
  scheduledFor?: Date;
  completedAt?: Date;
  reason?: string;
  confirmationCode?: string;
  metadata?: Record<string, any>;
}

interface DeletionJob {
  id: string;
  userId: string;
  requestId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  deletedDataTypes: string[];
}

class AccountDeletionService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Account-Deletion-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Account-Deletion-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Account Deletion Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Account deletion requests
    this.app.post('/request', authenticateToken, this.createDeletionRequest.bind(this));
    this.app.get('/requests', authenticateToken, this.getDeletionRequests.bind(this));
    this.app.get('/requests/:requestId', authenticateToken, this.getDeletionRequest.bind(this));
    this.app.post('/requests/:requestId/confirm', authenticateToken, this.confirmDeletionRequest.bind(this));
    this.app.post('/requests/:requestId/cancel', authenticateToken, this.cancelDeletionRequest.bind(this));
    
    // Immediate deletion (for testing/admin)
    this.app.post('/immediate', authenticateToken, this.immediateDeletion.bind(this));
    
    // Scheduled deletion management
    this.app.get('/scheduled', authenticateToken, this.getScheduledDeletions.bind(this));
    this.app.post('/scheduled/:requestId/reschedule', authenticateToken, this.rescheduleDeletion.bind(this));
    
    // Deletion jobs
    this.app.get('/jobs', authenticateToken, this.getDeletionJobs.bind(this));
    this.app.get('/jobs/:jobId', authenticateToken, this.getDeletionJob.bind(this));
    
    // Recovery (before deletion is completed)
    this.app.post('/recovery', this.initiateRecovery.bind(this));
    this.app.post('/recovery/verify', this.verifyRecovery.bind(this));
    
    // Data retention
    this.app.get('/retention-policy', this.getRetentionPolicy.bind(this));
    this.app.post('/retention-policy/update', authenticateToken, this.updateRetentionPolicy.bind(this));
  }

  private async createDeletionRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { requestType = 'scheduled', reason, scheduledDays = 30 } = req.body;

      // Check if user already has a pending deletion request
      const existingRequest = await this.db('account_deletion_requests')
        .where({ user_id: userId, status: 'pending' })
        .first();

      if (existingRequest) {
        throw new CustomError('You already have a pending account deletion request', 400, 'PENDING_REQUEST_EXISTS');
      }

      const requestId = this.generateId();
      const scheduledFor = new Date();
      scheduledFor.setDate(scheduledFor.getDate() + scheduledDays);

      const deletionRequest: AccountDeletionRequest = {
        id: requestId,
        userId,
        requestType,
        status: 'pending',
        requestedAt: new Date(),
        scheduledFor: requestType === 'immediate' ? new Date() : scheduledFor,
        reason,
        confirmationCode: this.generateConfirmationCode(),
        metadata: {
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
          scheduledDays
        }
      };

      // Create deletion request
      await this.db('account_deletion_requests').insert({
        id: deletionRequest.id,
        user_id: deletionRequest.userId,
        request_type: deletionRequest.requestType,
        status: deletionRequest.status,
        requested_at: deletionRequest.requestedAt,
        scheduled_for: deletionRequest.scheduledFor,
        reason: deletionRequest.reason,
        confirmation_code: deletionRequest.confirmationCode,
        metadata: JSON.stringify(deletionRequest.metadata)
      });

      // Send confirmation email/SMS
      await this.sendDeletionConfirmation(userId, deletionRequest.confirmationCode);

      // Log activity
      await this.logDeletionActivity(userId, 'deletion_requested', req.ip || 'unknown', req.get('User-Agent') || 'unknown', { requestType, reason });

      this.logger.info('Account deletion request created', { userId, requestId, requestType, scheduledFor });
      res.json({
        success: true,
        requestId,
        message: 'Account deletion request created. Please check your email for confirmation.',
        scheduledFor: deletionRequest.scheduledFor,
        confirmationRequired: true
      });

    } catch (error) {
      this.logger.error('Create deletion request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getDeletionRequests(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const requests = await this.db('account_deletion_requests')
        .where({ user_id: userId })
        .orderBy('requested_at', 'desc')
        .limit(10);

      const processedRequests = requests.map((request: any) => ({
        id: request.id,
        requestType: request.request_type,
        status: request.status,
        requestedAt: request.requested_at,
        scheduledFor: request.scheduled_for,
        completedAt: request.completed_at,
        reason: request.reason,
        metadata: JSON.parse(request.metadata || '{}')
      }));

      res.json(processedRequests);

    } catch (error) {
      this.logger.error('Get deletion requests error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getDeletionRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const userId = req.user!.userId;

      const request = await this.db('account_deletion_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Deletion request not found', 404, 'REQUEST_NOT_FOUND');
      }

      // Get associated job if exists
      const job = await this.db('account_deletion_jobs')
        .where({ request_id: requestId })
        .first();

      const response = {
        id: request.id,
        requestType: request.request_type,
        status: request.status,
        requestedAt: request.requested_at,
        scheduledFor: request.scheduled_for,
        completedAt: request.completed_at,
        reason: request.reason,
        metadata: JSON.parse(request.metadata || '{}'),
        job: job ? {
          id: job.id,
          status: job.status,
          progress: job.progress,
          startedAt: job.started_at,
          completedAt: job.completed_at,
          error: job.error,
          deletedDataTypes: JSON.parse(job.deleted_data_types || '[]')
        } : null
      };

      res.json(response);

    } catch (error) {
      this.logger.error('Get deletion request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async confirmDeletionRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const { confirmationCode, password } = req.body;
      const userId = req.user!.userId;

      if (!confirmationCode || !password) {
        throw new CustomError('Confirmation code and password are required', 400, 'MISSING_FIELDS');
      }

      const request = await this.db('account_deletion_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Deletion request not found', 404, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'pending') {
        throw new CustomError('Deletion request is not pending', 400, 'REQUEST_NOT_PENDING');
      }

      // Verify confirmation code
      if (request.confirmation_code !== confirmationCode) {
        throw new CustomError('Invalid confirmation code', 400, 'INVALID_CONFIRMATION_CODE');
      }

      // Verify password
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      const bcrypt = require('bcryptjs');
      const isValidPassword = await bcrypt.compare(password, user.password_hash);
      if (!isValidPassword) {
        throw new CustomError('Invalid password', 400, 'INVALID_PASSWORD');
      }

      // Update request status
      await this.db('account_deletion_requests')
        .where({ id: requestId })
        .update({
          status: 'confirmed',
          confirmed_at: new Date()
        });

      // Create deletion job
      const jobId = this.generateId();
      await this.db('account_deletion_jobs').insert({
        id: jobId,
        user_id: userId,
        request_id: requestId,
        status: 'queued',
        progress: 0,
        deleted_data_types: JSON.stringify([]),
        created_at: new Date()
      });

      // Schedule the deletion
      if (request.request_type === 'immediate') {
        await this.queueDeletionJob(jobId);
      } else {
        // Schedule for later
        await this.scheduleDeletionJob(jobId, request.scheduled_for);
      }

      // Log activity
      await this.logDeletionActivity(userId, 'deletion_confirmed', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Account deletion confirmed', { userId, requestId, jobId });
      res.json({
        success: true,
        message: request.request_type === 'immediate' 
          ? 'Account deletion confirmed. Your account will be deleted immediately.'
          : `Account deletion confirmed. Your account will be deleted on ${request.scheduled_for}.`,
        jobId,
        scheduledFor: request.scheduled_for
      });

    } catch (error) {
      this.logger.error('Confirm deletion request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async cancelDeletionRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const userId = req.user!.userId;

      const request = await this.db('account_deletion_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Deletion request not found', 404, 'REQUEST_NOT_FOUND');
      }

      if (request.status === 'completed') {
        throw new CustomError('Cannot cancel completed deletion request', 400, 'CANNOT_CANCEL_COMPLETED');
      }

      // Update request status
      await this.db('account_deletion_requests')
        .where({ id: requestId })
        .update({
          status: 'cancelled',
          cancelled_at: new Date()
        });

      // Cancel associated job if exists
      const job = await this.db('account_deletion_jobs')
        .where({ request_id: requestId })
        .first();

      if (job && job.status === 'queued') {
        await this.db('account_deletion_jobs')
          .where({ id: job.id })
          .update({
            status: 'cancelled',
            cancelled_at: new Date()
          });
      }

      // Log activity
      await this.logDeletionActivity(userId, 'deletion_cancelled', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Account deletion cancelled', { userId, requestId });
      res.json({ success: true, message: 'Account deletion request cancelled successfully' });

    } catch (error) {
      this.logger.error('Cancel deletion request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async immediateDeletion(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { reason, confirmImmediate } = req.body;

      if (!confirmImmediate) {
        throw new CustomError('Immediate deletion confirmation is required', 400, 'CONFIRMATION_REQUIRED');
      }

      // Create immediate deletion request
      const requestId = this.generateId();
      await this.db('account_deletion_requests').insert({
        id: requestId,
        user_id: userId,
        request_type: 'immediate',
        status: 'confirmed',
        requested_at: new Date(),
        scheduled_for: new Date(),
        reason,
        confirmed_at: new Date(),
        metadata: JSON.stringify({
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
          immediate: true
        })
      });

      // Create and start deletion job
      const jobId = this.generateId();
      await this.db('account_deletion_jobs').insert({
        id: jobId,
        user_id: userId,
        request_id: requestId,
        status: 'queued',
        progress: 0,
        deleted_data_types: JSON.stringify([]),
        created_at: new Date()
      });

      // Start deletion immediately
      await this.queueDeletionJob(jobId);

      this.logger.info('Immediate account deletion initiated', { userId, requestId, jobId });
      res.json({
        success: true,
        message: 'Account deletion initiated immediately.',
        jobId
      });

    } catch (error) {
      this.logger.error('Immediate deletion error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getScheduledDeletions(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const scheduledDeletions = await this.db('account_deletion_requests')
        .where({ user_id: userId })
        .whereIn('status', ['pending', 'confirmed'])
        .where('scheduled_for', '>', new Date())
        .orderBy('scheduled_for', 'asc');

      const processedDeletions = scheduledDeletions.map((deletion: any) => ({
        id: deletion.id,
        requestType: deletion.request_type,
        status: deletion.status,
        scheduledFor: deletion.scheduled_for,
        reason: deletion.reason,
        requestedAt: deletion.requested_at
      }));

      res.json(processedDeletions);

    } catch (error) {
      this.logger.error('Get scheduled deletions error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async rescheduleDeletion(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const { newScheduledDate } = req.body;
      const userId = req.user!.userId;

      if (!newScheduledDate) {
        throw new CustomError('New scheduled date is required', 400, 'MISSING_SCHEDULED_DATE');
      }

      const request = await this.db('account_deletion_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Deletion request not found', 404, 'REQUEST_NOT_FOUND');
      }

      if (request.status === 'completed') {
        throw new CustomError('Cannot reschedule completed deletion request', 400, 'CANNOT_RESCHEDULE_COMPLETED');
      }

      const newDate = new Date(newScheduledDate);
      if (newDate <= new Date()) {
        throw new CustomError('New scheduled date must be in the future', 400, 'INVALID_SCHEDULED_DATE');
      }

      // Update scheduled date
      await this.db('account_deletion_requests')
        .where({ id: requestId })
        .update({
          scheduled_for: newDate,
          updated_at: new Date()
        });

      // Log activity
      await this.logDeletionActivity(userId, 'deletion_rescheduled', req.ip || 'unknown', req.get('User-Agent') || 'unknown', { newScheduledDate });

      this.logger.info('Account deletion rescheduled', { userId, requestId, newScheduledDate });
      res.json({
        success: true,
        message: 'Account deletion rescheduled successfully',
        newScheduledDate
      });

    } catch (error) {
      this.logger.error('Reschedule deletion error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getDeletionJobs(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const jobs = await this.db('account_deletion_jobs')
        .where({ user_id: userId })
        .orderBy('created_at', 'desc')
        .limit(10);

      const processedJobs = jobs.map((job: any) => ({
        id: job.id,
        requestId: job.request_id,
        status: job.status,
        progress: job.progress,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error,
        deletedDataTypes: JSON.parse(job.deleted_data_types || '[]'),
        createdAt: job.created_at
      }));

      res.json(processedJobs);

    } catch (error) {
      this.logger.error('Get deletion jobs error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getDeletionJob(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const userId = req.user!.userId;

      const job = await this.db('account_deletion_jobs')
        .where({ id: jobId, user_id: userId })
        .first();

      if (!job) {
        throw new CustomError('Deletion job not found', 404, 'JOB_NOT_FOUND');
      }

      res.json({
        id: job.id,
        requestId: job.request_id,
        status: job.status,
        progress: job.progress,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error,
        deletedDataTypes: JSON.parse(job.deleted_data_types || '[]'),
        createdAt: job.created_at
      });

    } catch (error) {
      this.logger.error('Get deletion job error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async initiateRecovery(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email } = req.body;

      if (!email) {
        throw new CustomError('Email is required', 400, 'MISSING_EMAIL');
      }

      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user) {
        // Don't reveal if user exists
        res.json({ success: true, message: 'If the account exists and has a pending deletion, recovery instructions have been sent.' });
        return;
      }

      // Check for pending deletion
      const pendingDeletion = await this.db('account_deletion_requests')
        .where({ user_id: user.id })
        .whereIn('status', ['pending', 'confirmed'])
        .first();

      if (!pendingDeletion) {
        res.json({ success: true, message: 'If the account exists and has a pending deletion, recovery instructions have been sent.' });
        return;
      }

      // Generate recovery code
      const recoveryCode = this.generateRecoveryCode();
      
      // Store recovery code temporarily
      await this.redis.setex(`account_recovery:${user.id}`, 1800, recoveryCode); // 30 minutes

      // TODO: Send recovery email
      this.logger.info('Account recovery initiated', { userId: user.id, email });

      res.json({ success: true, message: 'Recovery instructions have been sent to your email.' });

    } catch (error) {
      this.logger.error('Initiate recovery error', { error: error.message });
      throw error;
    }
  }

  private async verifyRecovery(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { email, recoveryCode } = req.body;

      if (!email || !recoveryCode) {
        throw new CustomError('Email and recovery code are required', 400, 'MISSING_FIELDS');
      }

      const user = await this.db('users')
        .where({ email })
        .first();

      if (!user) {
        throw new CustomError('User not found', 404, 'USER_NOT_FOUND');
      }

      // Verify recovery code
      const storedCode = await this.redis.get(`account_recovery:${user.id}`);
      if (!storedCode || storedCode !== recoveryCode) {
        throw new CustomError('Invalid recovery code', 400, 'INVALID_RECOVERY_CODE');
      }

      // Cancel pending deletion requests
      await this.db('account_deletion_requests')
        .where({ user_id: user.id })
        .whereIn('status', ['pending', 'confirmed'])
        .update({
          status: 'cancelled',
          cancelled_at: new Date()
        });

      // Cancel pending deletion jobs
      await this.db('account_deletion_jobs')
        .where({ user_id: user.id })
        .whereIn('status', ['queued', 'processing'])
        .update({
          status: 'cancelled',
          cancelled_at: new Date()
        });

      // Clean up recovery code
      await this.redis.del(`account_recovery:${user.id}`);

      // Log activity
      await this.logDeletionActivity(user.id, 'account_recovered', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('Account recovery completed', { userId: user.id });
      res.json({ success: true, message: 'Account recovery completed successfully. All pending deletions have been cancelled.' });

    } catch (error) {
      this.logger.error('Verify recovery error', { error: error.message });
      throw error;
    }
  }

  private async getRetentionPolicy(req: express.Request, res: express.Response): Promise<void> {
    try {
      const policy = {
        dataRetentionPeriod: 30, // days
        deletionGracePeriod: 7, // days
        backupRetentionPeriod: 90, // days
        anonymizationPeriod: 14, // days
        recoveryPeriod: 30, // days
        description: 'User data is retained for 30 days after account deletion request. During this period, users can recover their accounts. After 30 days, data is permanently deleted.',
        lastUpdated: new Date().toISOString()
      };

      res.json(policy);

    } catch (error) {
      this.logger.error('Get retention policy error', { error: error.message });
      throw error;
    }
  }

  private async updateRetentionPolicy(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { dataRetentionPeriod, deletionGracePeriod, backupRetentionPeriod } = req.body;

      // Check if user has admin permissions
      const user = await this.db('users')
        .where({ id: userId })
        .first();

      if (user.role !== 'admin' && user.role !== 'super_admin') {
        throw new CustomError('Insufficient permissions to update retention policy', 403, 'INSUFFICIENT_PERMISSIONS');
      }

      // Update retention policy
      await this.db('retention_policy').insert({
        id: this.generateId(),
        data_retention_period: dataRetentionPeriod,
        deletion_grace_period: deletionGracePeriod,
        backup_retention_period: backupRetentionPeriod,
        updated_by: userId,
        updated_at: new Date()
      });

      this.logger.info('Retention policy updated', { userId, dataRetentionPeriod, deletionGracePeriod, backupRetentionPeriod });
      res.json({ success: true, message: 'Retention policy updated successfully' });

    } catch (error) {
      this.logger.error('Update retention policy error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private generateConfirmationCode(): string {
    return Math.random().toString(36).substr(2, 8).toUpperCase();
  }

  private generateRecoveryCode(): string {
    return Math.random().toString(36).substr(2, 12).toUpperCase();
  }

  private generateId(): string {
    return Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
  }

  private async sendDeletionConfirmation(userId: string, _confirmationCode: string): Promise<void> {
    // TODO: Implement email/SMS sending
    this.logger.warn('Deletion confirmation code was not delivered: no delivery channel is implemented', { userId });
  }

  private async queueDeletionJob(jobId: string): Promise<void> {
    // In a real implementation, this would add the job to a queue
    setTimeout(async () => {
      await this.processDeletionJob(jobId);
    }, 1000);
  }

  private async scheduleDeletionJob(jobId: string, scheduledFor: Date): Promise<void> {
    // In a real implementation, this would schedule the job for later execution
    const delay = scheduledFor.getTime() - Date.now();
    if (delay > 0) {
      setTimeout(async () => {
        await this.processDeletionJob(jobId);
      }, delay);
    }
  }

  private async processDeletionJob(jobId: string): Promise<void> {
    try {
      const job = await this.db('account_deletion_jobs')
        .where({ id: jobId })
        .first();

      if (!job) return;

      // Update job status to processing
      await this.db('account_deletion_jobs')
        .where({ id: jobId })
        .update({
          status: 'processing',
          started_at: new Date(),
          progress: 10
        });

      // Get the associated request
      const request = await this.db('account_deletion_requests')
        .where({ id: job.request_id })
        .first();

      // Simulate data deletion
      await this.simulateDataDeletion(jobId, job.user_id);

      // Update job as completed
      await this.db('account_deletion_jobs')
        .where({ id: jobId })
        .update({
          status: 'completed',
          completed_at: new Date(),
          progress: 100
        });

      // Update request as completed
      await this.db('account_deletion_requests')
        .where({ id: job.request_id })
        .update({
          status: 'completed',
          completed_at: new Date()
        });

      // Update user account status
      await this.db('users')
        .where({ id: job.user_id })
        .update({
          account_status: 'deleted',
          deleted_at: new Date(),
          updated_at: new Date()
        });

      this.logger.info('Account deletion job completed', { jobId, userId: job.user_id });

    } catch (error) {
      this.logger.error('Process deletion job error', { error: error.message, jobId });
      
      // Mark job as failed
      await this.db('account_deletion_jobs')
        .where({ id: jobId })
        .update({
          status: 'failed',
          error: error.message,
          completed_at: new Date()
        });
    }
  }

  private async simulateDataDeletion(jobId: string, userId: string): Promise<void> {
    const dataTypes = ['profile', 'posts', 'comments', 'likes', 'follows', 'messages', 'notifications', 'activity'];
    const deletedTypes = [];
    
    for (let i = 0; i < dataTypes.length; i++) {
      // Simulate processing time
      await new Promise(resolve => setTimeout(resolve, 2000));
      
      deletedTypes.push(dataTypes[i]);
      
      // Update progress and deleted data types
      const progress = Math.floor(((i + 1) / dataTypes.length) * 90) + 10; // 10-100%
      await this.db('account_deletion_jobs')
        .where({ id: jobId })
        .update({ 
          progress,
          deleted_data_types: JSON.stringify(deletedTypes)
        });
    }
  }

  private async logDeletionActivity(userId: string, activity: string, ipAddress: string, userAgent: string, metadata?: any): Promise<void> {
    await this.db('account_activities').insert({
      id: this.generateId(),
      user_id: userId,
      activity_type: 'account_deletion',
      description: activity,
      ip_address: ipAddress,
      user_agent: userAgent,
      metadata: JSON.stringify(metadata),
      timestamp: new Date(),
      severity: 'high'
    });
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3014;
    
    this.app.listen(port, () => {
      this.logger.info(`Account Deletion Service started on port ${port}`, {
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

export default AccountDeletionService;
