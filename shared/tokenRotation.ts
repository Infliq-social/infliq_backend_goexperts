/**
 * Token Rotation Service
 * Implements secure token refresh with rotation
 */

import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface RefreshTokenData {
  token: string;
  userId: string;
  deviceId: string;
  family: string; // Token family for tracking refresh chains
  expiresAt: Date;
  createdAt: Date;
  lastUsed: Date;
  revoked: boolean;
}

function jwtSecret(): string {
  const secret = process.env['JWT_SECRET'];
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return secret;
}

class TokenRotationService {
  private static instance: TokenRotationService;
  // In production, this should be in Redis or Database
  private refreshTokens: Map<string, RefreshTokenData> = new Map();
  private tokenFamilies: Map<string, Set<string>> = new Map();

  private readonly ACCESS_TOKEN_EXPIRY = '15m';
  private readonly REFRESH_TOKEN_EXPIRY = 7 * 24 * 60 * 60 * 1000; // 7 days
  private readonly MAX_REFRESH_WINDOW = 24 * 60 * 60 * 1000; // 24 hours

  private constructor() {}

  public static getInstance(): TokenRotationService {
    if (!TokenRotationService.instance) {
      TokenRotationService.instance = new TokenRotationService();
    }
    return TokenRotationService.instance;
  }

  /**
   * Generate new token pair
   */
  async generateTokenPair(
    userId: string,
    deviceId: string,
    additionalPayload: any = {}
  ): Promise<TokenPair> {
    const family = crypto.randomBytes(16).toString('hex');

    // Generate access token
    const accessToken = jwt.sign(
      {
        userId,
        deviceId,
        family,
        type: 'access',
        ...additionalPayload,
      },
      jwtSecret(),
      { expiresIn: this.ACCESS_TOKEN_EXPIRY }
    );

    // Generate refresh token
    const refreshToken = crypto.randomBytes(32).toString('hex');
    const hashedRefreshToken = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    // Store refresh token
    const now = new Date();
    const refreshTokenData: RefreshTokenData = {
      token: hashedRefreshToken,
      userId,
      deviceId,
      family,
      expiresAt: new Date(now.getTime() + this.REFRESH_TOKEN_EXPIRY),
      createdAt: now,
      lastUsed: now,
      revoked: false,
    };

    this.refreshTokens.set(hashedRefreshToken, refreshTokenData);

    // Track token family
    if (!this.tokenFamilies.has(family)) {
      this.tokenFamilies.set(family, new Set());
    }
    this.tokenFamilies.get(family)!.add(hashedRefreshToken);

    return {
      accessToken,
      refreshToken, // Send unhashed to client
      expiresIn: 15 * 60, // 15 minutes in seconds
    };
  }

  /**
   * Refresh access token with token rotation
   */
  async refreshAccessToken(
    refreshToken: string,
    deviceId: string
  ): Promise<TokenPair> {
    // Hash the received refresh token
    const hashedToken = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    // Find stored refresh token
    const tokenData = this.refreshTokens.get(hashedToken);

    if (!tokenData) {
      throw new Error('Invalid refresh token');
    }

    // Check if revoked
    if (tokenData.revoked) {
      // Possible token reuse attack - revoke entire family
      await this.revokeTokenFamily(tokenData.family);
      throw new Error('Refresh token has been revoked');
    }

    // Check expiration
    if (new Date() > tokenData.expiresAt) {
      this.refreshTokens.delete(hashedToken);
      throw new Error('Refresh token expired');
    }

    // Check device ID
    if (tokenData.deviceId !== deviceId) {
      // Possible token theft - revoke this token
      await this.revokeToken(hashedToken);
      throw new Error('Device mismatch');
    }

    // Check for token reuse (refresh window)
    const timeSinceLastUse = Date.now() - tokenData.lastUsed.getTime();
    if (timeSinceLastUse < 1000) {
      // Token was just used - possible replay attack
      await this.revokeTokenFamily(tokenData.family);
      throw new Error('Potential replay attack detected');
    }

    // Revoke old refresh token
    await this.revokeToken(hashedToken);

    // Generate new token pair with same family
    const newTokenPair = await this.generateTokenPairWithFamily(
      tokenData.userId,
      deviceId,
      tokenData.family
    );

    return newTokenPair;
  }

  /**
   * Generate token pair with existing family
   */
  private async generateTokenPairWithFamily(
    userId: string,
    deviceId: string,
    family: string
  ): Promise<TokenPair> {
    // Generate new access token
    const accessToken = jwt.sign(
      {
        userId,
        deviceId,
        family,
        type: 'access',
      },
      jwtSecret(),
      { expiresIn: this.ACCESS_TOKEN_EXPIRY }
    );

    // Generate new refresh token
    const refreshToken = crypto.randomBytes(32).toString('hex');
    const hashedRefreshToken = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    // Store new refresh token
    const now = new Date();
    const refreshTokenData: RefreshTokenData = {
      token: hashedRefreshToken,
      userId,
      deviceId,
      family, // Same family
      expiresAt: new Date(now.getTime() + this.REFRESH_TOKEN_EXPIRY),
      createdAt: now,
      lastUsed: now,
      revoked: false,
    };

    this.refreshTokens.set(hashedRefreshToken, refreshTokenData);

    // Add to token family
    if (!this.tokenFamilies.has(family)) {
      this.tokenFamilies.set(family, new Set());
    }
    this.tokenFamilies.get(family)!.add(hashedRefreshToken);

    return {
      accessToken,
      refreshToken,
      expiresIn: 15 * 60,
    };
  }

  /**
   * Revoke a single refresh token
   */
  async revokeToken(hashedToken: string): Promise<void> {
    const tokenData = this.refreshTokens.get(hashedToken);
    if (tokenData) {
      tokenData.revoked = true;
      tokenData.lastUsed = new Date();
    }
  }

  /**
   * Revoke entire token family (in case of compromise)
   */
  async revokeTokenFamily(family: string): Promise<void> {
    const familyTokens = this.tokenFamilies.get(family);
    if (familyTokens) {
      for (const hashedToken of familyTokens) {
        await this.revokeToken(hashedToken);
      }
      this.tokenFamilies.delete(family);
      
      console.warn(`[Security] Token family ${family} revoked - possible attack detected`);
    }
  }

  /**
   * Revoke all tokens for a user
   */
  async revokeAllUserTokens(userId: string): Promise<void> {
    for (const [hashedToken, tokenData] of this.refreshTokens.entries()) {
      if (tokenData.userId === userId) {
        await this.revokeToken(hashedToken);
      }
    }
  }

  /**
   * Revoke all tokens for a device
   */
  async revokeDeviceTokens(deviceId: string): Promise<void> {
    for (const [hashedToken, tokenData] of this.refreshTokens.entries()) {
      if (tokenData.deviceId === deviceId) {
        await this.revokeToken(hashedToken);
      }
    }
  }

  /**
   * Clean up expired tokens
   */
  cleanupExpiredTokens(): void {
    const now = new Date();
    const expired: string[] = [];

    for (const [hashedToken, tokenData] of this.refreshTokens.entries()) {
      if (now > tokenData.expiresAt || tokenData.revoked) {
        expired.push(hashedToken);
      }
    }

    for (const hashedToken of expired) {
      this.refreshTokens.delete(hashedToken);
    }

    console.log(`[TokenRotation] Cleaned up ${expired.length} expired tokens`);
  }

  /**
   * Get active tokens for user
   */
  getUserTokens(userId: string): RefreshTokenData[] {
    const tokens: RefreshTokenData[] = [];
    
    for (const tokenData of this.refreshTokens.values()) {
      if (tokenData.userId === userId && !tokenData.revoked) {
        tokens.push(tokenData);
      }
    }

    return tokens;
  }
}

const tokenRotationService = TokenRotationService.getInstance();

// Clean up expired tokens periodically
setInterval(() => {
  tokenRotationService.cleanupExpiredTokens();
}, 3600000); // Every hour

/**
 * Middleware to refresh tokens
 */
export const refreshTokenMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { refreshToken } = req.body;
    const deviceId = req.headers['x-device-id'] as string;

    if (!refreshToken) {
      return res.status(400).json({
        error: 'Refresh token required',
        code: 'REFRESH_TOKEN_REQUIRED',
      });
    }

    if (!deviceId) {
      return res.status(400).json({
        error: 'Device ID required',
        code: 'DEVICE_ID_REQUIRED',
      });
    }

    const tokenPair = await tokenRotationService.refreshAccessToken(
      refreshToken,
      deviceId
    );

    res.json({
      success: true,
      ...tokenPair,
    });
  } catch (error: any) {
    res.status(401).json({
      error: error.message || 'Token refresh failed',
      code: 'TOKEN_REFRESH_FAILED',
    });
  }
};

export default tokenRotationService;

