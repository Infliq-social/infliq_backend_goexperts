import { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import { createProxyMiddleware } from 'http-proxy-middleware';

// Security headers configuration
interface SecurityHeadersConfig {
  contentSecurityPolicy: {
    enabled: boolean;
    directives: any;
  };
  hsts: {
    enabled: boolean;
    maxAge: number;
    includeSubDomains: boolean;
    preload: boolean;
  };
  xssProtection: boolean;
  noSniff: boolean;
  frameOptions: string;
  referrerPolicy: string;
  permissionsPolicy: any;
  crossOriginEmbedderPolicy: boolean;
  crossOriginOpenerPolicy: string;
  crossOriginResourcePolicy: string;
}

// WAF rules
interface WAFRule {
  id: string;
  name: string;
  pattern: RegExp;
  action: 'block' | 'allow' | 'log';
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
}

// WAF configuration
interface WAFConfig {
  enabled: boolean;
  rules: WAFRule[];
  blockThreshold: number;
  logSuspiciousRequests: boolean;
  ipWhitelist: string[];
  ipBlacklist: string[];
}

class SecurityService {
  private config: SecurityHeadersConfig;
  private wafConfig: WAFConfig;
  private suspiciousIPs: Map<string, { count: number; lastSeen: Date }> = new Map();

  constructor() {
    this.config = this.getDefaultSecurityConfig();
    this.wafConfig = this.getDefaultWAFConfig();
    this.initializeWAFRules();
  }

  private getDefaultSecurityConfig(): SecurityHeadersConfig {
    return {
      contentSecurityPolicy: {
        enabled: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:", "https:"],
          connectSrc: ["'self'", "wss:", "https:"],
          mediaSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: []
        }
      },
      hsts: {
        enabled: true,
        maxAge: 31536000, // 1 year
        includeSubDomains: true,
        preload: true
      },
      xssProtection: true,
      noSniff: true,
      frameOptions: 'DENY',
      referrerPolicy: 'strict-origin-when-cross-origin',
      permissionsPolicy: {
        camera: [],
        microphone: [],
        geolocation: [],
        payment: [],
        usb: []
      },
      crossOriginEmbedderPolicy: true,
      crossOriginOpenerPolicy: 'same-origin',
      crossOriginResourcePolicy: 'same-origin'
    };
  }

  private getDefaultWAFConfig(): WAFConfig {
    return {
      enabled: true,
      rules: [],
      blockThreshold: 5,
      logSuspiciousRequests: true,
      ipWhitelist: [],
      ipBlacklist: []
    };
  }

  private initializeWAFRules(): void {
    this.wafConfig.rules = [
      // SQL Injection patterns
      {
        id: 'sql_injection_1',
        name: 'SQL Injection - Union',
        pattern: /union\s+select/i,
        action: 'block',
        severity: 'critical',
        description: 'Detected SQL injection attempt with UNION SELECT'
      },
      {
        id: 'sql_injection_2',
        name: 'SQL Injection - Drop Table',
        pattern: /drop\s+table/i,
        action: 'block',
        severity: 'critical',
        description: 'Detected SQL injection attempt with DROP TABLE'
      },
      {
        id: 'sql_injection_3',
        name: 'SQL Injection - OR 1=1',
        pattern: /or\s+1\s*=\s*1/i,
        action: 'block',
        severity: 'high',
        description: 'Detected SQL injection attempt with OR 1=1'
      },

      // XSS patterns
      {
        id: 'xss_1',
        name: 'XSS - Script Tag',
        pattern: /<script[^>]*>.*?<\/script>/i,
        action: 'block',
        severity: 'high',
        description: 'Detected XSS attempt with script tag'
      },
      {
        id: 'xss_2',
        name: 'XSS - JavaScript Protocol',
        pattern: /javascript:/i,
        action: 'block',
        severity: 'high',
        description: 'Detected XSS attempt with javascript: protocol'
      },
      {
        id: 'xss_3',
        name: 'XSS - Onload Event',
        pattern: /onload\s*=/i,
        action: 'block',
        severity: 'medium',
        description: 'Detected XSS attempt with onload event'
      },

      // Path traversal
      {
        id: 'path_traversal_1',
        name: 'Path Traversal - Directory',
        pattern: /\.\.\//,
        action: 'block',
        severity: 'high',
        description: 'Detected path traversal attempt'
      },
      {
        id: 'path_traversal_2',
        name: 'Path Traversal - Windows',
        pattern: /\.\.\\/,
        action: 'block',
        severity: 'high',
        description: 'Detected Windows path traversal attempt'
      },

      // Command injection
      {
        id: 'command_injection_1',
        name: 'Command Injection - Pipe',
        pattern: /\|\s*\w+/,
        action: 'block',
        severity: 'critical',
        description: 'Detected command injection attempt with pipe'
      },
      {
        id: 'command_injection_2',
        name: 'Command Injection - Semicolon',
        pattern: /;\s*\w+/,
        action: 'block',
        severity: 'high',
        description: 'Detected command injection attempt with semicolon'
      },

      // File inclusion
      {
        id: 'file_inclusion_1',
        name: 'File Inclusion - PHP',
        pattern: /include\s*\(/i,
        action: 'block',
        severity: 'high',
        description: 'Detected file inclusion attempt'
      },
      {
        id: 'file_inclusion_2',
        name: 'File Inclusion - Require',
        pattern: /require\s*\(/i,
        action: 'block',
        severity: 'high',
        description: 'Detected file inclusion attempt with require'
      },

      // LDAP injection
      {
        id: 'ldap_injection_1',
        name: 'LDAP Injection - Wildcard',
        pattern: /\*\)/,
        action: 'block',
        severity: 'high',
        description: 'Detected LDAP injection attempt'
      },

      // NoSQL injection
      {
        id: 'nosql_injection_1',
        name: 'NoSQL Injection - MongoDB',
        pattern: /\$where/i,
        action: 'block',
        severity: 'high',
        description: 'Detected NoSQL injection attempt'
      },

      // Suspicious patterns
      {
        id: 'suspicious_1',
        name: 'Suspicious - Long String',
        pattern: /.{1000,}/,
        action: 'log',
        severity: 'medium',
        description: 'Detected suspiciously long string'
      },
      {
        id: 'suspicious_2',
        name: 'Suspicious - Multiple Encodings',
        pattern: /%[0-9a-f]{2}%[0-9a-f]{2}%[0-9a-f]{2}/i,
        action: 'log',
        severity: 'low',
        description: 'Detected multiple URL encodings'
      }
    ];
  }

  // Security headers middleware
  securityHeadersMiddleware() {
    return helmet({
      contentSecurityPolicy: this.config.contentSecurityPolicy.enabled ? {
        directives: this.config.contentSecurityPolicy.directives
      } : false,
      hsts: this.config.hsts.enabled ? {
        maxAge: this.config.hsts.maxAge,
        includeSubDomains: this.config.hsts.includeSubDomains,
        preload: this.config.hsts.preload
      } : false,
      xssFilter: this.config.xssProtection,
      noSniff: this.config.noSniff,
      frameguard: { action: this.config.frameOptions },
      referrerPolicy: { policy: this.config.referrerPolicy },
      crossOriginEmbedderPolicy: this.config.crossOriginEmbedderPolicy,
      crossOriginOpenerPolicy: { policy: this.config.crossOriginOpenerPolicy },
      crossOriginResourcePolicy: { policy: this.config.crossOriginResourcePolicy }
    });
  }

  // WAF middleware
  wafMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!this.wafConfig.enabled) {
        return next();
      }

      // Check IP whitelist
      if (this.wafConfig.ipWhitelist.includes(req.ip || '')) {
        return next();
      }

      // Check IP blacklist
      if (this.wafConfig.ipBlacklist.includes(req.ip || '')) {
        return this.blockRequest(req, res, 'IP_BLACKLISTED');
      }

      // Analyze request
      const analysis = this.analyzeRequest(req);
      
      if (analysis.block) {
        return this.blockRequest(req, res, analysis.reason);
      }

      if (analysis.log) {
        this.logSuspiciousRequest(req, analysis);
      }

      next();
    };
  }

  // Analyze request for threats
  private analyzeRequest(req: Request): { block: boolean; log: boolean; reason?: string } {
    const requestString = JSON.stringify({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      query: req.query,
      params: req.params
    });

    let blockCount = 0;
    let logCount = 0;
    let reasons: string[] = [];

    // Check against WAF rules
    for (const rule of this.wafConfig.rules) {
      if (rule.pattern.test(requestString)) {
        if (rule.action === 'block') {
          blockCount++;
          reasons.push(rule.description);
        } else if (rule.action === 'log') {
          logCount++;
        }
      }
    }

    // Check for suspicious patterns
    const suspiciousPatterns = this.detectSuspiciousPatterns(req);
    if (suspiciousPatterns.length > 0) {
      logCount++;
      reasons.push(...suspiciousPatterns);
    }

    // Update IP tracking
    this.updateIPTracking(req.ip || 'unknown', blockCount > 0);

    return {
      block: blockCount > 0 || this.isIPBlocked(req.ip || 'unknown'),
      log: logCount > 0,
      reason: reasons.join(', ')
    };
  }

  // Detect suspicious patterns
  private detectSuspiciousPatterns(req: Request): string[] {
    const patterns: string[] = [];

    // Check for rapid requests
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const ipData = this.suspiciousIPs.get(ip);
    
    if (ipData) {
      const timeDiff = now - ipData.lastSeen.getTime();
      if (timeDiff < 1000 && ipData.count > 10) {
        patterns.push('Rapid requests detected');
      }
    }

    // Check for unusual user agents
    const userAgent = req.get('User-Agent') || '';
    if (userAgent.length > 500) {
      patterns.push('Unusually long user agent');
    }

    // Check for missing common headers
    if (!req.get('Accept') || !req.get('Accept-Language')) {
      patterns.push('Missing common headers');
    }

    // Check for suspicious file extensions
    const suspiciousExtensions = ['.exe', '.bat', '.cmd', '.scr', '.pif'];
    if (suspiciousExtensions.some(ext => req.url.includes(ext))) {
      patterns.push('Suspicious file extension');
    }

    return patterns;
  }

  // Update IP tracking
  private updateIPTracking(ip: string, isSuspicious: boolean): void {
    const now = new Date();
    const ipData = this.suspiciousIPs.get(ip);

    if (ipData) {
      ipData.count++;
      ipData.lastSeen = now;
    } else {
      this.suspiciousIPs.set(ip, {
        count: 1,
        lastSeen: now
      });
    }

    // Clean up old entries
    if (this.suspiciousIPs.size > 10000) {
      const cutoff = new Date(now.getTime() - 3600000); // 1 hour ago
      for (const [key, value] of this.suspiciousIPs.entries()) {
        if (value.lastSeen < cutoff) {
          this.suspiciousIPs.delete(key);
        }
      }
    }
  }

  // Check if IP is blocked
  private isIPBlocked(ip: string): boolean {
    const ipData = this.suspiciousIPs.get(ip);
    return ipData ? ipData.count >= this.wafConfig.blockThreshold : false;
  }

  // Block request
  private blockRequest(req: Request, res: Response, reason: string): void {
    res.status(403).json({
      error: 'Access denied',
      code: 'WAF_BLOCKED',
      reason,
      timestamp: new Date().toISOString()
    });

    // Log blocked request
    console.warn(`WAF blocked request from ${req.ip}: ${reason}`);
  }

  // Log suspicious request
  private logSuspiciousRequest(req: Request, analysis: any): void {
    if (this.wafConfig.logSuspiciousRequests) {
      console.warn(`Suspicious request from ${req.ip}: ${analysis.reason}`, {
        url: req.url,
        method: req.method,
        userAgent: req.get('User-Agent'),
        timestamp: new Date().toISOString()
      });
    }
  }

  // Public methods
  addWAFRule(rule: WAFRule): void {
    this.wafConfig.rules.push(rule);
  }

  removeWAFRule(ruleId: string): void {
    this.wafConfig.rules = this.wafConfig.rules.filter(rule => rule.id !== ruleId);
  }

  updateSecurityConfig(config: Partial<SecurityHeadersConfig>): void {
    this.config = { ...this.config, ...config };
  }

  updateWAFConfig(config: Partial<WAFConfig>): void {
    this.wafConfig = { ...this.wafConfig, ...config };
  }

  getSecurityStatus(): any {
    return {
      securityHeaders: this.config,
      waf: {
        enabled: this.wafConfig.enabled,
        rulesCount: this.wafConfig.rules.length,
        blockedIPs: this.suspiciousIPs.size
      }
    };
  }
}

export default SecurityService;
