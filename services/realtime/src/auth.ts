import jwt from 'jsonwebtoken';
import type { Request } from 'express';
import { AppError } from './errors';

export type Principal = {
  userId: string;
  username?: string;
  deviceId: string;
  expiresAt?: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function normalizeDeviceId(value: unknown): string | null {
  return typeof value === 'string' && DEVICE_ID.test(value) ? value : null;
}

/** Verifies an access token issued by the auth service ({ userId, type: 'access' }). */
export function verifyAccessToken(token: string, secret: string): { userId: string; username?: string; expiresAt?: number } {
  let decoded: jwt.JwtPayload | string;
  try {
    decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch (error) {
    const expired = error instanceof jwt.TokenExpiredError;
    throw new AppError('UNAUTHENTICATED', expired ? 'Session expired.' : 'Invalid access token.', { expired });
  }
  if (typeof decoded === 'string') throw new AppError('UNAUTHENTICATED', 'Invalid access token.');
  if (decoded.type === 'refresh') throw new AppError('UNAUTHENTICATED', 'Refresh tokens cannot be used here.');
  const userId = decoded.userId ?? decoded.sub;
  if (!isUuid(userId)) throw new AppError('UNAUTHENTICATED', 'Invalid access token.');
  return {
    userId,
    username: typeof decoded.username === 'string' ? decoded.username : undefined,
    expiresAt: typeof decoded.exp === 'number' ? decoded.exp * 1000 : undefined,
  };
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() || null : null;
}

export function signAccessToken(secret: string, claims: { userId: string; username: string }, expiresIn: string): string {
  return jwt.sign({ ...claims, type: 'access' }, secret, { algorithm: 'HS256', expiresIn } as jwt.SignOptions);
}
