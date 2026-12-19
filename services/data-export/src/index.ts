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

interface DataExportRequest {
  id: string;
  userId: string;
  requestType: 'full_export' | 'partial_export' | 'specific_data';
  status: 'pending' | 'processing' | 'completed' | 'failed';
  requestedAt: Date;
  completedAt?: Date;
  downloadUrl?: string;
  expiresAt: Date;
  dataTypes: string[];
  format: 'json' | 'csv' | 'xml';
  metadata?: Record<string, any>;
}

interface DataExportJob {
  id: string;
  userId: string;
  requestId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  result?: any;
}

class DataExportService {
  private app: express.Application;
  private logger: Logger;
  private config: ServiceConfig;
  private db: any;
  private redis: RedisClient;

  constructor(config: ServiceConfig) {
    this.app = express();
    this.config = config;
    this.logger = Logger.getInstance('Data-Export-Service');
    this.db = createDatabaseConnection(config.database);
    this.redis = RedisClient.getInstance(config.redis);
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(requestLogger('Data-Export-Service'));
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'Data Export Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
      });
    });

    // Data export requests
    this.app.post('/request', authenticateToken, this.createExportRequest.bind(this));
    this.app.get('/requests', authenticateToken, this.getExportRequests.bind(this));
    this.app.get('/requests/:requestId', authenticateToken, this.getExportRequest.bind(this));
    this.app.get('/requests/:requestId/download', authenticateToken, this.downloadExport.bind(this));
    this.app.delete('/requests/:requestId', authenticateToken, this.cancelExportRequest.bind(this));
    
    // Export job management
    this.app.get('/jobs', authenticateToken, this.getExportJobs.bind(this));
    this.app.get('/jobs/:jobId', authenticateToken, this.getExportJob.bind(this));
    this.app.post('/jobs/:jobId/retry', authenticateToken, this.retryExportJob.bind(this));
    
    // Data types and formats
    this.app.get('/data-types', this.getAvailableDataTypes.bind(this));
    this.app.get('/formats', this.getAvailableFormats.bind(this));
    
    // GDPR compliance endpoints
    this.app.post('/gdpr/export', authenticateToken, this.createGDPRExport.bind(this));
    this.app.post('/gdpr/anonymize', authenticateToken, this.anonymizeUserData.bind(this));
    this.app.post('/gdpr/delete', authenticateToken, this.deleteUserData.bind(this));
    this.app.get('/gdpr/status', authenticateToken, this.getGDPRStatus.bind(this));
  }

  private async createExportRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { requestType, dataTypes, format = 'json', metadata } = req.body;

      if (!requestType || !dataTypes || !Array.isArray(dataTypes)) {
        throw new CustomError('Request type and data types are required', 400, 'MISSING_FIELDS');
      }

      // Validate data types
      const availableDataTypes = await this.getAvailableDataTypesFromDB();
      const invalidTypes = dataTypes.filter((type: string) => !availableDataTypes.includes(type));
      if (invalidTypes.length > 0) {
        throw new CustomError(`Invalid data types: ${invalidTypes.join(', ')}`, 400, 'INVALID_DATA_TYPES');
      }

      // Check if user has pending requests
      const pendingRequests = await this.db('data_export_requests')
        .where({ user_id: userId, status: 'pending' })
        .count('* as count')
        .first();

      if (parseInt(pendingRequests.count as string) >= 3) {
        throw new CustomError('Too many pending export requests. Please wait for existing requests to complete.', 400, 'TOO_MANY_REQUESTS');
      }

      const requestId = this.generateId();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7); // 7 days

      const exportRequest: DataExportRequest = {
        id: requestId,
        userId,
        requestType,
        status: 'pending',
        requestedAt: new Date(),
        expiresAt,
        dataTypes,
        format,
        metadata
      };

      // Create export request
      await this.db('data_export_requests').insert({
        id: exportRequest.id,
        user_id: exportRequest.userId,
        request_type: exportRequest.requestType,
        status: exportRequest.status,
        requested_at: exportRequest.requestedAt,
        expires_at: exportRequest.expiresAt,
        data_types: JSON.stringify(exportRequest.dataTypes),
        format: exportRequest.format,
        metadata: JSON.stringify(exportRequest.metadata)
      });

      // Create export job
      const jobId = this.generateId();
      await this.db('data_export_jobs').insert({
        id: jobId,
        user_id: userId,
        request_id: requestId,
        status: 'queued',
        progress: 0,
        created_at: new Date()
      });

      // Queue the job for processing
      await this.queueExportJob(jobId);

      this.logger.info('Export request created', { userId, requestId, requestType, dataTypes });
      res.json({
        success: true,
        requestId,
        message: 'Export request created successfully. You will be notified when it\'s ready for download.',
        estimatedCompletionTime: '15-30 minutes'
      });

    } catch (error) {
      this.logger.error('Create export request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getExportRequests(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      // Check cache first
      const cacheKey = `export_requests:${userId}:${page}:${limit}`;
      const cachedData = await this.redis.get(cacheKey);
      
      if (cachedData) {
        res.json(JSON.parse(cachedData));
        return;
      }

      const requests = await this.db('data_export_requests')
        .where({ user_id: userId })
        .orderBy('requested_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      // Get total count
      const totalCount = await this.db('data_export_requests')
        .where({ user_id: userId })
        .count('* as count')
        .first();

      const total = parseInt(totalCount.count as string);

      // Process requests
      const processedRequests = requests.map((request: any) => ({
        id: request.id,
        requestType: request.request_type,
        status: request.status,
        requestedAt: request.requested_at,
        completedAt: request.completed_at,
        expiresAt: request.expires_at,
        downloadUrl: request.download_url,
        dataTypes: JSON.parse(request.data_types),
        format: request.format,
        metadata: JSON.parse(request.metadata || '{}')
      }));

      const response = {
        data: processedRequests,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };

      // Cache response
      await this.redis.set(cacheKey, JSON.stringify(response), 300);

      res.json(response);

    } catch (error) {
      this.logger.error('Get export requests error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getExportRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const userId = req.user!.userId;

      const request = await this.db('data_export_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Export request not found', 404, 'REQUEST_NOT_FOUND');
      }

      // Get associated job
      const job = await this.db('data_export_jobs')
        .where({ request_id: requestId })
        .first();

      const response = {
        id: request.id,
        requestType: request.request_type,
        status: request.status,
        requestedAt: request.requested_at,
        completedAt: request.completed_at,
        expiresAt: request.expires_at,
        downloadUrl: request.download_url,
        dataTypes: JSON.parse(request.data_types),
        format: request.format,
        metadata: JSON.parse(request.metadata || '{}'),
        job: job ? {
          id: job.id,
          status: job.status,
          progress: job.progress,
          startedAt: job.started_at,
          completedAt: job.completed_at,
          error: job.error
        } : null
      };

      res.json(response);

    } catch (error) {
      this.logger.error('Get export request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async downloadExport(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const userId = req.user!.userId;

      const request = await this.db('data_export_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Export request not found', 404, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'completed') {
        throw new CustomError('Export is not ready for download', 400, 'EXPORT_NOT_READY');
      }

      if (new Date() > new Date(request.expires_at)) {
        throw new CustomError('Export download link has expired', 400, 'DOWNLOAD_EXPIRED');
      }

      // TODO: Implement actual file download from storage
      // For now, return the download URL
      res.json({
        downloadUrl: request.download_url,
        expiresAt: request.expires_at,
        format: request.format,
        size: request.file_size
      });

    } catch (error) {
      this.logger.error('Download export error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async cancelExportRequest(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { requestId } = req.params;
      const userId = req.user!.userId;

      const request = await this.db('data_export_requests')
        .where({ id: requestId, user_id: userId })
        .first();

      if (!request) {
        throw new CustomError('Export request not found', 404, 'REQUEST_NOT_FOUND');
      }

      if (request.status === 'completed') {
        throw new CustomError('Cannot cancel completed export request', 400, 'CANNOT_CANCEL_COMPLETED');
      }

      // Update request status
      await this.db('data_export_requests')
        .where({ id: requestId })
        .update({ 
          status: 'cancelled',
          cancelled_at: new Date()
        });

      // Cancel associated job
      await this.db('data_export_jobs')
        .where({ request_id: requestId })
        .update({ 
          status: 'cancelled',
          cancelled_at: new Date()
        });

      // Clear cache
      await this.clearUserExportCache(userId);

      this.logger.info('Export request cancelled', { userId, requestId });
      res.json({ success: true, message: 'Export request cancelled successfully' });

    } catch (error) {
      this.logger.error('Cancel export request error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getExportJobs(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      const jobs = await this.db('data_export_jobs')
        .where({ user_id: userId })
        .orderBy('created_at', 'desc')
        .limit(50);

      const processedJobs = jobs.map((job: any) => ({
        id: job.id,
        requestId: job.request_id,
        status: job.status,
        progress: job.progress,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error,
        createdAt: job.created_at
      }));

      res.json(processedJobs);

    } catch (error) {
      this.logger.error('Get export jobs error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getExportJob(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const userId = req.user!.userId;

      const job = await this.db('data_export_jobs')
        .where({ id: jobId, user_id: userId })
        .first();

      if (!job) {
        throw new CustomError('Export job not found', 404, 'JOB_NOT_FOUND');
      }

      res.json({
        id: job.id,
        requestId: job.request_id,
        status: job.status,
        progress: job.progress,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        error: job.error,
        createdAt: job.created_at
      });

    } catch (error) {
      this.logger.error('Get export job error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async retryExportJob(req: express.Request, res: express.Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const userId = req.user!.userId;

      const job = await this.db('data_export_jobs')
        .where({ id: jobId, user_id: userId })
        .first();

      if (!job) {
        throw new CustomError('Export job not found', 404, 'JOB_NOT_FOUND');
      }

      if (job.status !== 'failed') {
        throw new CustomError('Can only retry failed jobs', 400, 'CANNOT_RETRY_JOB');
      }

      // Reset job status
      await this.db('data_export_jobs')
        .where({ id: jobId })
        .update({
          status: 'queued',
          progress: 0,
          error: null,
          retry_count: (job.retry_count || 0) + 1
        });

      // Queue the job for processing
      await this.queueExportJob(jobId);

      this.logger.info('Export job retried', { userId, jobId });
      res.json({ success: true, message: 'Export job queued for retry' });

    } catch (error) {
      this.logger.error('Retry export job error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getAvailableDataTypes(req: express.Request, res: express.Response): Promise<void> {
    try {
      const dataTypes = await this.getAvailableDataTypesFromDB();
      res.json(dataTypes);
    } catch (error) {
      this.logger.error('Get available data types error', { error: error.message });
      throw error;
    }
  }

  private async getAvailableFormats(req: express.Request, res: express.Response): Promise<void> {
    try {
      const formats = ['json', 'csv', 'xml'];
      res.json(formats);
    } catch (error) {
      this.logger.error('Get available formats error', { error: error.message });
      throw error;
    }
  }

  private async createGDPRExport(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Create a full GDPR export request
      const requestId = this.generateId();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 30); // 30 days for GDPR

      await this.db('data_export_requests').insert({
        id: requestId,
        user_id: userId,
        request_type: 'full_export',
        status: 'pending',
        requested_at: new Date(),
        expires_at: expiresAt,
        data_types: JSON.stringify(['profile', 'posts', 'comments', 'likes', 'follows', 'messages', 'notifications', 'activity']),
        format: 'json',
        metadata: JSON.stringify({ gdpr: true })
      });

      // Create export job
      const jobId = this.generateId();
      await this.db('data_export_jobs').insert({
        id: jobId,
        user_id: userId,
        request_id: requestId,
        status: 'queued',
        progress: 0,
        created_at: new Date()
      });

      // Queue the job
      await this.queueExportJob(jobId);

      this.logger.info('GDPR export request created', { userId, requestId });
      res.json({
        success: true,
        requestId,
        message: 'GDPR data export request created. You will receive an email when ready.',
        estimatedCompletionTime: '24-48 hours'
      });

    } catch (error) {
      this.logger.error('Create GDPR export error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async anonymizeUserData(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { confirmAnonymization } = req.body;

      if (!confirmAnonymization) {
        throw new CustomError('Anonymization confirmation is required', 400, 'CONFIRMATION_REQUIRED');
      }

      // Start anonymization process
      await this.db('users')
        .where({ id: userId })
        .update({
          email: `anonymized_${userId}@example.com`,
          phone_number: null,
          full_name: 'Anonymized User',
          date_of_birth: null,
          address: null,
          profile_picture_url: null,
          bio: null,
          is_anonymized: true,
          updated_at: new Date()
        });

      // Log activity
      await this.logDataExportActivity(userId, 'data_anonymized', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('User data anonymized', { userId });
      res.json({ success: true, message: 'User data has been anonymized successfully' });

    } catch (error) {
      this.logger.error('Anonymize user data error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async deleteUserData(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { confirmDeletion, password } = req.body;

      if (!confirmDeletion || !password) {
        throw new CustomError('Deletion confirmation and password are required', 400, 'CONFIRMATION_AND_PASSWORD_REQUIRED');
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

      // Start deletion process (soft delete first)
      await this.db('users')
        .where({ id: userId })
        .update({
          account_status: 'deleted',
          deleted_at: new Date(),
          updated_at: new Date()
        });

      // Schedule hard deletion for 30 days later
      await this.db('data_deletion_schedule').insert({
        user_id: userId,
        scheduled_for: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        status: 'scheduled',
        created_at: new Date()
      });

      // Log activity
      await this.logDataExportActivity(userId, 'account_deletion_requested', req.ip || 'unknown', req.get('User-Agent') || 'unknown');

      this.logger.info('User account deletion requested', { userId });
      res.json({ 
        success: true, 
        message: 'Account deletion has been scheduled. Your data will be permanently deleted in 30 days.',
        deletionDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      });

    } catch (error) {
      this.logger.error('Delete user data error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  private async getGDPRStatus(req: express.Request, res: express.Response): Promise<void> {
    try {
      const userId = req.user!.userId;

      // Get recent GDPR requests
      const gdprRequests = await this.db('data_export_requests')
        .where({ user_id: userId })
        .whereRaw("metadata::text LIKE '%gdpr%'")
        .orderBy('requested_at', 'desc')
        .limit(5);

      // Get deletion status
      const deletionSchedule = await this.db('data_deletion_schedule')
        .where({ user_id: userId })
        .first();

      res.json({
        gdprRequests: gdprRequests.map((req: any) => ({
          id: req.id,
          type: req.request_type,
          status: req.status,
          requestedAt: req.requested_at,
          completedAt: req.completed_at
        })),
        deletionStatus: deletionSchedule ? {
          scheduled: deletionSchedule.scheduled_for,
          status: deletionSchedule.status
        } : null
      });

    } catch (error) {
      this.logger.error('Get GDPR status error', { error: error.message, userId: req.user?.userId });
      throw error;
    }
  }

  // Helper methods
  private async getAvailableDataTypesFromDB(): Promise<string[]> {
    return [
      'profile',
      'posts',
      'comments',
      'likes',
      'follows',
      'messages',
      'notifications',
      'activity',
      'settings',
      'devices',
      'security_events'
    ];
  }

  private async queueExportJob(jobId: string): Promise<void> {
    // In a real implementation, this would add the job to a queue (e.g., Bull, Agenda)
    // For now, we'll simulate the job processing
    setTimeout(async () => {
      await this.processExportJob(jobId);
    }, 1000);
  }

  private async processExportJob(jobId: string): Promise<void> {
    try {
      const job = await this.db('data_export_jobs')
        .where({ id: jobId })
        .first();

      if (!job) return;

      // Update job status to processing
      await this.db('data_export_jobs')
        .where({ id: jobId })
        .update({
          status: 'processing',
          started_at: new Date(),
          progress: 10
        });

      // Get the associated request
      const request = await this.db('data_export_requests')
        .where({ id: job.request_id })
        .first();

      // Simulate data collection
      await this.simulateDataCollection(jobId, request);

      // Update job as completed
      await this.db('data_export_jobs')
        .where({ id: jobId })
        .update({
          status: 'completed',
          completed_at: new Date(),
          progress: 100
        });

      // Update request as completed
      await this.db('data_export_requests')
        .where({ id: job.request_id })
        .update({
          status: 'completed',
          completed_at: new Date(),
          download_url: `https://storage.infliq.com/exports/${jobId}.${request.format}`,
          file_size: Math.floor(Math.random() * 10000000) + 1000000 // Random size between 1-10MB
        });

      this.logger.info('Export job completed', { jobId, requestId: job.request_id });

    } catch (error) {
      this.logger.error('Process export job error', { error: error.message, jobId });
      
      // Mark job as failed
      await this.db('data_export_jobs')
        .where({ id: jobId })
        .update({
          status: 'failed',
          error: error.message,
          completed_at: new Date()
        });
    }
  }

  private async simulateDataCollection(jobId: string, request: any): Promise<void> {
    const dataTypes = JSON.parse(request.data_types);
    
    for (let i = 0; i < dataTypes.length; i++) {
      // Simulate processing time
      await new Promise(resolve => setTimeout(resolve, 2000));
      
      // Update progress
      const progress = Math.floor(((i + 1) / dataTypes.length) * 90) + 10; // 10-100%
      await this.db('data_export_jobs')
        .where({ id: jobId })
        .update({ progress });
    }
  }

  private async logDataExportActivity(userId: string, activity: string, ipAddress: string, userAgent: string): Promise<void> {
    await this.db('account_activities').insert({
      id: this.generateId(),
      user_id: userId,
      activity_type: 'data_export',
      description: activity,
      ip_address: ipAddress,
      user_agent: userAgent,
      timestamp: new Date(),
      severity: 'medium'
    });
  }

  private async clearUserExportCache(userId: string): Promise<void> {
    const patterns = [
      `export_requests:${userId}:*`,
      `export_jobs:${userId}:*`
    ];

    for (const pattern of patterns) {
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    }
  }

  private generateId(): string {
    return Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  public start(): void {
    const port = this.config.port || 3013;
    
    this.app.listen(port, () => {
      this.logger.info(`Data Export Service started on port ${port}`, {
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

export default DataExportService;
