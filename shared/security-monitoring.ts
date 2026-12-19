import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';
import { createClient } from '@redis/client';

// Threat types
export enum ThreatType {
  SQL_INJECTION = 'sql_injection',
  XSS = 'xss',
  PATH_TRAVERSAL = 'path_traversal',
  COMMAND_INJECTION = 'command_injection',
  BRUTE_FORCE = 'brute_force',
  DDoS = 'ddos',
  BOT_ATTACK = 'bot_attack',
  SUSPICIOUS_BEHAVIOR = 'suspicious_behavior',
  UNAUTHORIZED_ACCESS = 'unauthorized_access',
  DATA_EXFILTRATION = 'data_exfiltration'
}

// Threat severity
export enum ThreatSeverity {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
  CRITICAL = 'critical'
}

// Threat detection result
interface ThreatDetectionResult {
  detected: boolean;
  threatType: ThreatType;
  severity: ThreatSeverity;
  confidence: number;
  description: string;
  indicators: string[];
  recommendedAction: string;
}

// Security event
interface SecurityEvent {
  id: string;
  timestamp: Date;
  threatType: ThreatType;
  severity: ThreatSeverity;
  sourceIP: string;
  userAgent: string;
  requestPath: string;
  requestMethod: string;
  description: string;
  indicators: string[];
  actionTaken: string;
  resolved: boolean;
}

// Security metrics
interface SecurityMetrics {
  totalThreats: number;
  threatsByType: Record<ThreatType, number>;
  threatsBySeverity: Record<ThreatSeverity, number>;
  blockedIPs: number;
  suspiciousIPs: number;
  last24Hours: number;
  last7Days: number;
  last30Days: number;
}

class SecurityMonitoringService {
  private redis: Redis;
  private securityEvents: Map<string, SecurityEvent> = new Map();
  private threatPatterns: Map<ThreatType, RegExp[]> = new Map();
  private ipThreatScores: Map<string, number> = new Map();
  private alertThresholds: Map<ThreatSeverity, number> = new Map();

  constructor(redis: Redis) {
    this.redis = redis;
    this.initializeThreatPatterns();
    this.initializeAlertThresholds();
    this.startMonitoringTasks();
  }

  private initializeThreatPatterns(): void {
    // SQL Injection patterns
    this.threatPatterns.set(ThreatType.SQL_INJECTION, [
      /union\s+select/i,
      /drop\s+table/i,
      /delete\s+from/i,
      /insert\s+into/i,
      /update\s+set/i,
      /or\s+1\s*=\s*1/i,
      /and\s+1\s*=\s*1/i,
      /'\s*or\s*'/,
      /"\s*or\s*"/,
      /sleep\s*\(/i,
      /waitfor\s+delay/i,
      /benchmark\s*\(/i
    ]);

    // XSS patterns
    this.threatPatterns.set(ThreatType.XSS, [
      /<script[^>]*>.*?<\/script>/i,
      /javascript:/i,
      /vbscript:/i,
      /onload\s*=/i,
      /onerror\s*=/i,
      /onclick\s*=/i,
      /onmouseover\s*=/i,
      /<iframe[^>]*>/i,
      /<object[^>]*>/i,
      /<embed[^>]*>/i,
      /<link[^>]*>/i,
      /<meta[^>]*>/i
    ]);

    // Path traversal patterns
    this.threatPatterns.set(ThreatType.PATH_TRAVERSAL, [
      /\.\.\//,
      /\.\.\\/,
      /\.\.%2f/i,
      /\.\.%5c/i,
      /\.\.%252f/i,
      /\.\.%255c/i,
      /\.\.%c0%af/i,
      /\.\.%c1%9c/i
    ]);

    // Command injection patterns
    this.threatPatterns.set(ThreatType.COMMAND_INJECTION, [
      /\|\s*\w+/,
      /;\s*\w+/,
      /&&\s*\w+/,
      /\|\|\s*\w+/,
      /`[^`]*`/,
      /\$\([^)]*\)/,
      /exec\s*\(/i,
      /system\s*\(/i,
      /shell_exec\s*\(/i,
      /passthru\s*\(/i
    ]);

    // Bot attack patterns
    this.threatPatterns.set(ThreatType.BOT_ATTACK, [
      /bot/i,
      /crawler/i,
      /spider/i,
      /scraper/i,
      /automated/i,
      /python-requests/i,
      /curl/i,
      /wget/i,
      /httpie/i,
      /postman/i
    ]);
  }

  private initializeAlertThresholds(): void {
    this.alertThresholds.set(ThreatSeverity.LOW, 10);
    this.alertThresholds.set(ThreatSeverity.MEDIUM, 5);
    this.alertThresholds.set(ThreatSeverity.HIGH, 3);
    this.alertThresholds.set(ThreatSeverity.CRITICAL, 1);
  }

  // Main threat detection middleware
  threatDetectionMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      // Analyze request for threats
      const threats = this.detectThreats(req);
      
      if (threats.length > 0) {
        // Log threats
        threats.forEach(threat => {
          this.logSecurityEvent(req, threat);
        });

        // Check if any threats require blocking
        const criticalThreats = threats.filter(t => t.severity === ThreatSeverity.CRITICAL);
        if (criticalThreats.length > 0) {
          return this.handleCriticalThreat(req, res, criticalThreats[0]);
        }

        // Check if IP should be blocked
        if (this.shouldBlockIP(req.ip || 'unknown')) {
          return this.handleIPBlock(req, res);
        }
      }

      // Update IP threat score
      this.updateIPThreatScore(req.ip || 'unknown', threats);

      next();
    };
  }

  // Detect threats in request
  private detectThreats(req: Request): ThreatDetectionResult[] {
    const threats: ThreatDetectionResult[] = [];
    const requestString = JSON.stringify({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      query: req.query,
      params: req.params
    });

    // Check each threat type
    for (const [threatType, patterns] of this.threatPatterns.entries()) {
      for (const pattern of patterns) {
        if (pattern.test(requestString)) {
          const threat = this.createThreatDetectionResult(threatType, pattern, req);
          threats.push(threat);
        }
      }
    }

    // Check for brute force attacks
    const bruteForceThreat = this.detectBruteForce(req);
    if (bruteForceThreat) {
      threats.push(bruteForceThreat);
    }

    // Check for DDoS attacks
    const ddosThreat = this.detectDDoS(req);
    if (ddosThreat) {
      threats.push(ddosThreat);
    }

    // Check for suspicious behavior
    const suspiciousBehavior = this.detectSuspiciousBehavior(req);
    if (suspiciousBehavior) {
      threats.push(suspiciousBehavior);
    }

    return threats;
  }

  // Create threat detection result
  private createThreatDetectionResult(
    threatType: ThreatType,
    pattern: RegExp,
    req: Request
  ): ThreatDetectionResult {
    const severity = this.getThreatSeverity(threatType);
    const confidence = this.calculateThreatConfidence(threatType, pattern, req);

    return {
      detected: true,
      threatType,
      severity,
      confidence,
      description: `Detected ${threatType} attack`,
      indicators: [pattern.source],
      recommendedAction: this.getRecommendedAction(threatType, severity)
    };
  }

  // Get threat severity
  private getThreatSeverity(threatType: ThreatType): ThreatSeverity {
    const severityMap = {
      [ThreatType.SQL_INJECTION]: ThreatSeverity.CRITICAL,
      [ThreatType.XSS]: ThreatSeverity.HIGH,
      [ThreatType.PATH_TRAVERSAL]: ThreatSeverity.HIGH,
      [ThreatType.COMMAND_INJECTION]: ThreatSeverity.CRITICAL,
      [ThreatType.BRUTE_FORCE]: ThreatSeverity.MEDIUM,
      [ThreatType.DDoS]: ThreatSeverity.HIGH,
      [ThreatType.BOT_ATTACK]: ThreatSeverity.MEDIUM,
      [ThreatType.SUSPICIOUS_BEHAVIOR]: ThreatSeverity.LOW,
      [ThreatType.UNAUTHORIZED_ACCESS]: ThreatSeverity.HIGH,
      [ThreatType.DATA_EXFILTRATION]: ThreatSeverity.CRITICAL
    };

    return severityMap[threatType];
  }

  // Calculate threat confidence
  private calculateThreatConfidence(
    threatType: ThreatType,
    pattern: RegExp,
    req: Request
  ): number {
    let confidence = 0.5; // Base confidence

    // Increase confidence based on threat type
    switch (threatType) {
      case ThreatType.SQL_INJECTION:
      case ThreatType.COMMAND_INJECTION:
        confidence += 0.3;
        break;
      case ThreatType.XSS:
      case ThreatType.PATH_TRAVERSAL:
        confidence += 0.2;
        break;
      default:
        confidence += 0.1;
    }

    // Increase confidence for multiple indicators
    const requestString = JSON.stringify(req);
    const matches = requestString.match(pattern);
    if (matches && matches.length > 1) {
      confidence += 0.2;
    }

    // Increase confidence for suspicious IP
    const ip = req.ip || 'unknown';
    const ipScore = this.ipThreatScores.get(ip) || 0;
    confidence += Math.min(ipScore * 0.1, 0.3);

    return Math.min(confidence, 1.0);
  }

  // Get recommended action
  private getRecommendedAction(threatType: ThreatType, severity: ThreatSeverity): string {
    if (severity === ThreatSeverity.CRITICAL) {
      return 'Block IP and alert security team';
    } else if (severity === ThreatSeverity.HIGH) {
      return 'Block IP and log event';
    } else if (severity === ThreatSeverity.MEDIUM) {
      return 'Rate limit IP and monitor';
    } else {
      return 'Log event and monitor';
    }
  }

  // Detect brute force attacks
  private detectBruteForce(req: Request): ThreatDetectionResult | null {
    const ip = req.ip || 'unknown';
    const key = `brute_force:${ip}`;
    
    // Check Redis for recent failed attempts
    return new Promise<ThreatDetectionResult | null>((resolve) => {
      this.redis.get(key, (err, result) => {
        if (err || !result) {
          resolve(null);
          return;
        }

        const attempts = parseInt(result);
        if (attempts > 5) {
          resolve({
            detected: true,
            threatType: ThreatType.BRUTE_FORCE,
            severity: ThreatSeverity.MEDIUM,
            confidence: 0.8,
            description: 'Detected brute force attack',
            indicators: [`${attempts} failed attempts`],
            recommendedAction: 'Block IP and alert security team'
          });
        } else {
          resolve(null);
        }
      });
    });
  }

  // Detect DDoS attacks
  private detectDDoS(req: Request): ThreatDetectionResult | null {
    const ip = req.ip || 'unknown';
    const key = `ddos:${ip}`;
    
    return new Promise<ThreatDetectionResult | null>((resolve) => {
      this.redis.get(key, (err, result) => {
        if (err || !result) {
          resolve(null);
          return;
        }

        const requests = parseInt(result);
        if (requests > 100) { // More than 100 requests per minute
          resolve({
            detected: true,
            threatType: ThreatType.DDoS,
            severity: ThreatSeverity.HIGH,
            confidence: 0.9,
            description: 'Detected DDoS attack',
            indicators: [`${requests} requests per minute`],
            recommendedAction: 'Block IP and activate DDoS protection'
          });
        } else {
          resolve(null);
        }
      });
    });
  }

  // Detect suspicious behavior
  private detectSuspiciousBehavior(req: Request): ThreatDetectionResult | null {
    const ip = req.ip || 'unknown';
    const userAgent = req.get('User-Agent') || '';
    
    // Check for unusual patterns
    const suspiciousPatterns = [
      userAgent.length > 500,
      !req.get('Accept'),
      !req.get('Accept-Language'),
      req.url.includes('..'),
      req.url.includes('<script'),
      req.url.includes('union select')
    ];

    const suspiciousCount = suspiciousPatterns.filter(Boolean).length;
    
    if (suspiciousCount >= 3) {
      return {
        detected: true,
        threatType: ThreatType.SUSPICIOUS_BEHAVIOR,
        severity: ThreatSeverity.LOW,
        confidence: 0.6,
        description: 'Detected suspicious behavior',
        indicators: [`${suspiciousCount} suspicious patterns`],
        recommendedAction: 'Monitor and log event'
      };
    }

    return null;
  }

  // Update IP threat score
  private updateIPThreatScore(ip: string, threats: ThreatDetectionResult[]): void {
    const currentScore = this.ipThreatScores.get(ip) || 0;
    let newScore = currentScore;

    threats.forEach(threat => {
      switch (threat.severity) {
        case ThreatSeverity.CRITICAL:
          newScore += 10;
          break;
        case ThreatSeverity.HIGH:
          newScore += 5;
          break;
        case ThreatSeverity.MEDIUM:
          newScore += 2;
          break;
        case ThreatSeverity.LOW:
          newScore += 1;
          break;
      }
    });

    // Decay score over time
    newScore *= 0.95;

    this.ipThreatScores.set(ip, newScore);
  }

  // Check if IP should be blocked
  private shouldBlockIP(ip: string): boolean {
    const score = this.ipThreatScores.get(ip) || 0;
    return score > 50; // Block if score exceeds 50
  }

  // Handle critical threat
  private handleCriticalThreat(req: Request, res: Response, threat: ThreatDetectionResult): void {
    res.status(403).json({
      error: 'Access denied',
      code: 'CRITICAL_THREAT_DETECTED',
      threat: threat.threatType,
      severity: threat.severity,
      timestamp: new Date().toISOString()
    });

    // Alert security team
    this.alertSecurityTeam(threat, req);
  }

  // Handle IP block
  private handleIPBlock(req: Request, res: Response): void {
    res.status(403).json({
      error: 'Access denied',
      code: 'IP_BLOCKED',
      reason: 'Suspicious activity detected',
      timestamp: new Date().toISOString()
    });
  }

  // Log security event
  private logSecurityEvent(req: Request, threat: ThreatDetectionResult): void {
    const event: SecurityEvent = {
      id: this.generateEventId(),
      timestamp: new Date(),
      threatType: threat.threatType,
      severity: threat.severity,
      sourceIP: req.ip || 'unknown',
      userAgent: req.get('User-Agent') || 'unknown',
      requestPath: req.url,
      requestMethod: req.method,
      description: threat.description,
      indicators: threat.indicators,
      actionTaken: threat.recommendedAction,
      resolved: false
    };

    this.securityEvents.set(event.id, event);
    
    // Store in Redis for persistence
    this.redis.setex(
      `security_event:${event.id}`,
      86400, // 24 hours
      JSON.stringify(event)
    );

    console.warn(`Security event logged: ${event.threatType} from ${event.sourceIP}`);
  }

  // Alert security team
  private alertSecurityTeam(threat: ThreatDetectionResult, req: Request): void {
    const alert = {
      timestamp: new Date(),
      threat: threat.threatType,
      severity: threat.severity,
      sourceIP: req.ip || 'unknown',
      userAgent: req.get('User-Agent') || 'unknown',
      requestPath: req.url,
      description: threat.description,
      recommendedAction: threat.recommendedAction
    };

    // In a real implementation, this would send alerts via:
    // - Email
    // - Slack
    // - PagerDuty
    // - SMS
    
    console.error('SECURITY ALERT:', alert);
  }

  // Start monitoring tasks
  private startMonitoringTasks(): void {
    // Clean up old events every hour
    setInterval(() => {
      this.cleanupOldEvents();
    }, 3600000);

    // Generate security report every day
    setInterval(() => {
      this.generateSecurityReport();
    }, 86400000);
  }

  // Clean up old events
  private cleanupOldEvents(): void {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // 7 days ago
    
    for (const [id, event] of this.securityEvents.entries()) {
      if (event.timestamp < cutoff) {
        this.securityEvents.delete(id);
      }
    }
  }

  // Generate security report
  private generateSecurityReport(): void {
    const metrics = this.getSecurityMetrics();
    
    console.log('Security Report:', {
      date: new Date(),
      totalThreats: metrics.totalThreats,
      threatsByType: metrics.threatsByType,
      threatsBySeverity: metrics.threatsBySeverity,
      blockedIPs: metrics.blockedIPs,
      suspiciousIPs: metrics.suspiciousIPs
    });
  }

  // Get security metrics
  getSecurityMetrics(): SecurityMetrics {
    const events = Array.from(this.securityEvents.values());
    const now = new Date();
    const last24Hours = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last7Days = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const last30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const threatsByType: Record<ThreatType, number> = {} as Record<ThreatType, number>;
    const threatsBySeverity: Record<ThreatSeverity, number> = {} as Record<ThreatSeverity, number>;

    // Initialize counters
    Object.values(ThreatType).forEach(type => {
      threatsByType[type] = 0;
    });
    Object.values(ThreatSeverity).forEach(severity => {
      threatsBySeverity[severity] = 0;
    });

    // Count threats
    events.forEach(event => {
      threatsByType[event.threatType]++;
      threatsBySeverity[event.severity]++;
    });

    return {
      totalThreats: events.length,
      threatsByType,
      threatsBySeverity,
      blockedIPs: Array.from(this.ipThreatScores.values()).filter(score => score > 50).length,
      suspiciousIPs: this.ipThreatScores.size,
      last24Hours: events.filter(e => e.timestamp > last24Hours).length,
      last7Days: events.filter(e => e.timestamp > last7Days).length,
      last30Days: events.filter(e => e.timestamp > last30Days).length
    };
  }

  // Utility methods
  private generateEventId(): string {
    return `evt_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  // Public methods
  async getSecurityEvents(limit: number = 100): Promise<SecurityEvent[]> {
    return Array.from(this.securityEvents.values())
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, limit);
  }

  async getThreatScore(ip: string): Promise<number> {
    return this.ipThreatScores.get(ip) || 0;
  }

  async addThreatPattern(threatType: ThreatType, pattern: RegExp): Promise<void> {
    if (!this.threatPatterns.has(threatType)) {
      this.threatPatterns.set(threatType, []);
    }
    this.threatPatterns.get(threatType)!.push(pattern);
  }

  async removeThreatPattern(threatType: ThreatType, pattern: RegExp): Promise<void> {
    const patterns = this.threatPatterns.get(threatType);
    if (patterns) {
      const index = patterns.findIndex(p => p.source === pattern.source);
      if (index !== -1) {
        patterns.splice(index, 1);
      }
    }
  }
}

export default SecurityMonitoringService;
