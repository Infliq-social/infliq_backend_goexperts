import crypto from 'crypto';
import type { Config } from './config';

export type IceServer = { urls: string[]; username?: string; credential?: string };

/**
 * Ephemeral TURN credentials in the coturn REST API format (use-auth-secret):
 * username = "<expiry unix seconds>:<userId>", credential = base64(HMAC-SHA1(secret, username)).
 */
export function turnCredentials(config: Config['turn'], userId: string, now = Date.now()) {
  const iceServers: IceServer[] = [];
  if (config.stunUrls.length) iceServers.push({ urls: config.stunUrls });
  const expiresAt = Math.floor(now / 1000) + config.ttlSeconds;
  const relay = !!(config.secret && config.urls.length);
  if (relay) {
    const username = `${expiresAt}:${userId}`;
    const credential = crypto.createHmac('sha1', config.secret!).update(username).digest('base64');
    iceServers.push({ urls: config.urls, username, credential });
  }
  return { iceServers, ttlSeconds: config.ttlSeconds, expiresAt: new Date(expiresAt * 1000).toISOString(), relay };
}
