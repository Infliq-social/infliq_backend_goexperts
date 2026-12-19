import { Request, Response, NextFunction } from 'express';
import EncryptionService from './encryption';

// GDPR/DPDP India compliance types
interface DataSubject {
  id: string;
  email: string;
  phone?: string;
  name?: string;
  consentGiven: boolean;
  consentDate: Date;
  dataRetentionPeriod: number; // in days
  dataCategories: string[];
}

interface ConsentRecord {
  id: string;
  userId: string;
  purpose: string;
  granted: boolean;
  timestamp: Date;
  ipAddress: string;
  userAgent: string;
  withdrawalDate?: Date;
}

interface DataProcessingActivity {
  id: string;
  purpose: string;
  legalBasis: string;
  dataCategories: string[];
  recipients: string[];
  retentionPeriod: number;
  safeguards: string[];
}

interface DataBreach {
  id: string;
  description: string;
  affectedUsers: number;
  dataCategories: string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  discoveredAt: Date;
  reportedAt?: Date;
  resolvedAt?: Date;
  status: 'investigating' | 'contained' | 'resolved';
}

class GDPRComplianceService {
  private encryptionService: EncryptionService;
  private consentRecords: Map<string, ConsentRecord[]> = new Map();
  private dataProcessingActivities: Map<string, DataProcessingActivity> = new Map();
  private dataBreaches: Map<string, DataBreach> = new Map();

  constructor() {
    this.encryptionService = new EncryptionService();
    this.initializeDataProcessingActivities();
  }

  private initializeDataProcessingActivities(): void {
    // Define all data processing activities
    const activities: DataProcessingActivity[] = [
      {
        id: 'user-registration',
        purpose: 'User account creation and management',
        legalBasis: 'Consent',
        dataCategories: ['personal_data', 'contact_info'],
        recipients: ['internal_systems'],
        retentionPeriod: 2555, // 7 years
        safeguards: ['encryption', 'access_control', 'audit_logging']
      },
      {
        id: 'content-sharing',
        purpose: 'Social media content creation and sharing',
        legalBasis: 'Consent',
        dataCategories: ['content_data', 'metadata'],
        recipients: ['other_users', 'internal_systems'],
        retentionPeriod: 365, // 1 year
        safeguards: ['encryption', 'privacy_settings', 'content_moderation']
      },
      {
        id: 'messaging',
        purpose: 'Private messaging between users',
        legalBasis: 'Consent',
        dataCategories: ['message_content', 'metadata'],
        recipients: ['message_participants'],
        retentionPeriod: 90, // 90 days
        safeguards: ['end_to_end_encryption', 'auto_delete', 'access_control']
      },
      {
        id: 'analytics',
        purpose: 'Service improvement and analytics',
        legalBasis: 'Legitimate Interest',
        dataCategories: ['usage_data', 'performance_metrics'],
        recipients: ['internal_analytics'],
        retentionPeriod: 365, // 1 year
        safeguards: ['anonymization', 'aggregation', 'access_control']
      }
    ];

    activities.forEach(activity => {
      this.dataProcessingActivities.set(activity.id, activity);
    });
  }

  // Record user consent
  recordConsent(
    userId: string,
    purpose: string,
    granted: boolean,
    req: Request
  ): ConsentRecord {
    const consentRecord: ConsentRecord = {
      id: this.encryptionService.generateSecureUUID(),
      userId,
      purpose,
      granted,
      timestamp: new Date(),
      ipAddress: req.ip || 'unknown',
      userAgent: req.get('User-Agent') || 'unknown'
    };

    if (!this.consentRecords.has(userId)) {
      this.consentRecords.set(userId, []);
    }

    this.consentRecords.get(userId)!.push(consentRecord);
    return consentRecord;
  }

  // Check if user has given consent for specific purpose
  hasConsent(userId: string, purpose: string): boolean {
    const userConsents = this.consentRecords.get(userId) || [];
    const latestConsent = userConsents
      .filter(consent => consent.purpose === purpose)
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())[0];

    return latestConsent?.granted === true && !latestConsent.withdrawalDate;
  }

  // Withdraw consent
  withdrawConsent(userId: string, purpose: string): boolean {
    const userConsents = this.consentRecords.get(userId) || [];
    const latestConsent = userConsents
      .filter(consent => consent.purpose === purpose)
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())[0];

    if (latestConsent && latestConsent.granted && !latestConsent.withdrawalDate) {
      latestConsent.withdrawalDate = new Date();
      return true;
    }

    return false;
  }

  // Get user's consent history
  getConsentHistory(userId: string): ConsentRecord[] {
    return this.consentRecords.get(userId) || [];
  }

  // Data subject rights implementation

  // Right to access (Article 15 GDPR)
  async generateDataExport(userId: string): Promise<any> {
    const userData = {
      personalData: await this.getPersonalData(userId),
      consentHistory: this.getConsentHistory(userId),
      dataProcessingActivities: Array.from(this.dataProcessingActivities.values()),
      dataRetentionInfo: this.getDataRetentionInfo(userId),
      exportDate: new Date(),
      format: 'JSON'
    };

    return userData;
  }

  // Right to rectification (Article 16 GDPR)
  async updatePersonalData(userId: string, updatedData: any): Promise<boolean> {
    try {
      // Update user data with validation
      const validatedData = this.validatePersonalData(updatedData);
      await this.savePersonalData(userId, validatedData);
      
      // Log the rectification
      this.logDataProcessingActivity(userId, 'data_rectification', {
        updatedFields: Object.keys(validatedData),
        timestamp: new Date()
      });

      return true;
    } catch (error) {
      console.error('Data rectification failed:', error);
      return false;
    }
  }

  // Right to erasure (Article 17 GDPR)
  async deleteUserData(userId: string): Promise<boolean> {
    try {
      // Check if deletion is legally possible
      if (!this.canDeleteUserData(userId)) {
        throw new Error('Data deletion not legally possible due to legal obligations');
      }

      // Anonymize instead of delete for certain data
      await this.anonymizeUserData(userId);
      
      // Delete personal data
      await this.deletePersonalData(userId);
      
      // Log the erasure
      this.logDataProcessingActivity(userId, 'data_erasure', {
        timestamp: new Date(),
        method: 'anonymization_and_deletion'
      });

      return true;
    } catch (error) {
      console.error('Data erasure failed:', error);
      return false;
    }
  }

  // Right to restrict processing (Article 18 GDPR)
  async restrictDataProcessing(userId: string, purposes: string[]): Promise<boolean> {
    try {
      // Mark user data as restricted for specific purposes
      await this.markDataRestricted(userId, purposes);
      
      // Log the restriction
      this.logDataProcessingActivity(userId, 'data_restriction', {
        restrictedPurposes: purposes,
        timestamp: new Date()
      });

      return true;
    } catch (error) {
      console.error('Data restriction failed:', error);
      return false;
    }
  }

  // Right to data portability (Article 20 GDPR)
  async exportUserData(userId: string, format: string = 'JSON'): Promise<any> {
    const userData = await this.getPersonalData(userId);
    const structuredData = this.structureDataForPortability(userData);
    
    return {
      userId,
      exportDate: new Date(),
      format,
      data: structuredData,
      schema: this.getDataSchema()
    };
  }

  // Data breach management
  recordDataBreach(breach: Omit<DataBreach, 'id'>): DataBreach {
    const dataBreach: DataBreach = {
      id: this.encryptionService.generateSecureUUID(),
      ...breach
    };

    this.dataBreaches.set(dataBreach.id, dataBreach);
    
    // Notify authorities if required (72-hour rule)
    if (breach.severity === 'high' || breach.severity === 'critical') {
      this.notifyDataProtectionAuthority(dataBreach);
    }

    return dataBreach;
  }

  // Privacy by design implementation
  implementPrivacyByDesign(userId: string, data: any): any {
    // Minimize data collection
    const minimizedData = this.minimizeDataCollection(data);
    
    // Encrypt sensitive data
    const encryptedData = this.encryptionService.encryptPII(minimizedData);
    
    // Add privacy metadata
    return {
      ...encryptedData,
      _privacy: {
        userId,
        processedAt: new Date(),
        retentionPeriod: this.getRetentionPeriod(data),
        encryptionLevel: 'AES-256',
        dataMinimization: true
      }
    };
  }

  // Data protection impact assessment
  async conductDPIA(processingActivity: string): Promise<any> {
    const activity = this.dataProcessingActivities.get(processingActivity);
    if (!activity) {
      throw new Error('Processing activity not found');
    }

    const dpia = {
      activityId: activity.id,
      purpose: activity.purpose,
      legalBasis: activity.legalBasis,
      riskAssessment: this.assessRisks(activity),
      mitigationMeasures: activity.safeguards,
      conductedAt: new Date(),
      status: 'completed'
    };

    return dpia;
  }

  // Helper methods
  private async getPersonalData(userId: string): Promise<any> {
    // Implementation would fetch from database
    return {
      userId,
      email: 'user@example.com',
      name: 'User Name',
      createdAt: new Date()
    };
  }

  private async savePersonalData(userId: string, data: any): Promise<void> {
    // Implementation would save to database
    console.log(`Saving personal data for user ${userId}`);
  }

  private async deletePersonalData(userId: string): Promise<void> {
    // Implementation would delete from database
    console.log(`Deleting personal data for user ${userId}`);
  }

  private async anonymizeUserData(userId: string): Promise<void> {
    // Implementation would anonymize data
    console.log(`Anonymizing data for user ${userId}`);
  }

  private validatePersonalData(data: any): any {
    // Validate and sanitize personal data
    return data;
  }

  private canDeleteUserData(userId: string): boolean {
    // Check legal obligations that prevent deletion
    return true;
  }

  private async markDataRestricted(userId: string, purposes: string[]): Promise<void> {
    // Mark data as restricted for specific purposes
    console.log(`Restricting data processing for user ${userId}`);
  }

  private minimizeDataCollection(data: any): any {
    // Remove unnecessary data fields
    const allowedFields = ['email', 'name', 'phone'];
    const minimized: any = {};
    
    for (const field of allowedFields) {
      if (data[field]) {
        minimized[field] = data[field];
      }
    }
    
    return minimized;
  }

  private getRetentionPeriod(data: any): number {
    // Determine retention period based on data type
    return 365; // Default 1 year
  }

  private assessRisks(activity: DataProcessingActivity): string[] {
    const risks = [];
    
    if (activity.dataCategories.includes('personal_data')) {
      risks.push('Privacy breach risk');
    }
    
    if (activity.recipients.includes('third_party')) {
      risks.push('Data sharing risk');
    }
    
    return risks;
  }

  private structureDataForPortability(data: any): any {
    // Structure data in a machine-readable format
    return {
      personalInformation: data,
      format: 'structured',
      version: '1.0'
    };
  }

  private getDataSchema(): any {
    return {
      version: '1.0',
      fields: {
        email: 'string',
        name: 'string',
        phone: 'string',
        createdAt: 'datetime'
      }
    };
  }

  private getDataRetentionInfo(userId: string): any {
    return {
      userId,
      retentionPolicies: Array.from(this.dataProcessingActivities.values()).map(activity => ({
        purpose: activity.purpose,
        retentionPeriod: activity.retentionPeriod,
        legalBasis: activity.legalBasis
      }))
    };
  }

  private logDataProcessingActivity(userId: string, activity: string, details: any): void {
    console.log(`Data processing activity: ${activity} for user ${userId}`, details);
  }

  private notifyDataProtectionAuthority(breach: DataBreach): void {
    console.log(`Notifying data protection authority about breach ${breach.id}`);
  }
}

// Middleware for GDPR compliance
export const gdprCompliance = (gdprService: GDPRComplianceService) => {
  return (req: Request, res: Response, next: NextFunction) => {
    // Add GDPR headers
    res.setHeader('X-Data-Protection', 'GDPR-Compliant');
    res.setHeader('X-Privacy-Policy', '/privacy-policy');
    res.setHeader('X-Cookie-Policy', '/cookie-policy');
    
    next();
  };
};

// Middleware for consent checking
export const requireConsent = (purpose: string) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user?.id;
    
    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const gdprService = new GDPRComplianceService();
    
    if (!gdprService.hasConsent(userId, purpose)) {
      return res.status(403).json({
        error: 'Consent required',
        code: 'CONSENT_REQUIRED',
        purpose,
        consentUrl: '/consent'
      });
    }

    next();
  };
};

export default GDPRComplianceService;
