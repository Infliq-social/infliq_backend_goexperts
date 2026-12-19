export type Environment = 'development' | 'test' | 'production';

export type ApnsConfig = { keyPath: string; keyId: string; teamId: string; bundleId: string; production: boolean };

export type Config = {
  env: Environment;
  port: number;
  publicUrl: string;
  databaseUrl: string;
  dbPoolMax: number;
  redisUrl: string;
  jwtSecret: string;
  allowDevTokens: boolean;
  corsOrigins: string[];
  metricsToken?: string;
  turn: { secret?: string; urls: string[]; stunUrls: string[]; ttlSeconds: number };
  media: {
    driver: 's3' | 'local';
    bucket?: string;
    region?: string;
    localDir: string;
    urlTtlSeconds: number;
    signingSecret: string;
  };
  push: {
    enabled: boolean;
    messagePreviews: boolean;
    expoAccessToken?: string;
    apns?: ApnsConfig;
    fcmServiceAccountPath?: string;
  };
  calls: { ringTimeoutMs: number; reconnectGraceMs: number; sweepIntervalMs: number; maxDurationMs: number };
  retention: { callHistoryDays: number; closedReportDays: number; revokedDeviceDays: number };
};

type Env = Record<string, string | undefined>;

function list(value: string | undefined): string[] {
  return (value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function databaseUrl(env: Env): string {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const user = encodeURIComponent(env.DB_USER || 'postgres');
  const password = env.DB_PASSWORD ? `:${encodeURIComponent(env.DB_PASSWORD)}` : '';
  return `postgres://${user}${password}@${env.DB_HOST || 'localhost'}:${env.DB_PORT || 5432}/${env.DB_NAME || 'infliq'}`;
}

function redisUrl(env: Env): string {
  if (env.REDIS_URL) return env.REDIS_URL;
  const password = env.REDIS_PASSWORD ? `:${encodeURIComponent(env.REDIS_PASSWORD)}@` : '';
  return `redis://${password}${env.REDIS_HOST || 'localhost'}:${env.REDIS_PORT || 6379}/${env.REDIS_DB || 0}`;
}

export function loadConfig(env: Env = process.env): Config {
  const mode: Environment = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development';
  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error('JWT_SECRET must be set (at least 16 characters).');
  }
  if (mode === 'production' && (jwtSecret.length < 32 || /^your[-_ ]/i.test(jwtSecret))) {
    throw new Error('JWT_SECRET is a placeholder or shorter than 32 characters.');
  }
  const allowDevTokens = env.ALLOW_DEV_TOKENS === 'true';
  if (allowDevTokens && mode === 'production') {
    throw new Error('ALLOW_DEV_TOKENS cannot be enabled in production.');
  }
  const port = int(env.REALTIME_PORT || env.PORT, 3005);
  const mediaDriver = env.MEDIA_DRIVER === 's3' ? 's3' : 'local';
  if (mediaDriver === 'local' && mode === 'production') {
    throw new Error('MEDIA_DRIVER=s3 is required in production.');
  }
  if (mediaDriver === 's3' && !env.S3_BUCKET) {
    throw new Error('S3_BUCKET is required when MEDIA_DRIVER=s3.');
  }

  const apns = env.APNS_KEY_PATH && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_BUNDLE_ID
    ? {
      keyPath: env.APNS_KEY_PATH,
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      bundleId: env.APNS_BUNDLE_ID,
      production: env.APNS_PRODUCTION === 'true',
    }
    : undefined;

  return {
    env: mode,
    port,
    publicUrl: (env.REALTIME_PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, ''),
    databaseUrl: databaseUrl(env),
    dbPoolMax: int(env.DB_POOL_MAX, 10),
    redisUrl: redisUrl(env),
    jwtSecret,
    allowDevTokens,
    corsOrigins: list(env.ALLOWED_ORIGINS),
    metricsToken: env.METRICS_TOKEN || undefined,
    turn: {
      secret: env.TURN_SECRET || undefined,
      urls: list(env.TURN_URLS),
      stunUrls: list(env.STUN_URLS).length ? list(env.STUN_URLS) : ['stun:stun.l.google.com:19302'],
      ttlSeconds: Math.min(int(env.TURN_TTL_SECONDS, 3600), 86400),
    },
    media: {
      driver: mediaDriver,
      bucket: env.S3_BUCKET || undefined,
      region: env.AWS_REGION || undefined,
      localDir: env.MEDIA_LOCAL_DIR || 'uploads/chat',
      urlTtlSeconds: Math.min(int(env.MEDIA_URL_TTL_SECONDS, 300), 3600),
      signingSecret: env.MEDIA_SIGNING_SECRET || jwtSecret,
    },
    push: {
      enabled: env.PUSH_ENABLED !== 'false',
      messagePreviews: env.PUSH_MESSAGE_PREVIEWS !== 'false',
      expoAccessToken: env.EXPO_ACCESS_TOKEN || undefined,
      apns,
      fcmServiceAccountPath: env.FCM_SERVICE_ACCOUNT_PATH || undefined,
    },
    calls: {
      ringTimeoutMs: int(env.CALL_RING_TIMEOUT_MS, 45000),
      reconnectGraceMs: int(env.CALL_RECONNECT_GRACE_MS, 30000),
      sweepIntervalMs: int(env.CALL_SWEEP_INTERVAL_MS, 2000),
      maxDurationMs: int(env.CALL_MAX_DURATION_MS, 4 * 60 * 60 * 1000),
    },
    retention: {
      callHistoryDays: int(env.CALL_HISTORY_RETENTION_DAYS, 365),
      closedReportDays: int(env.CLOSED_REPORT_RETENTION_DAYS, 730),
      revokedDeviceDays: int(env.REVOKED_DEVICE_RETENTION_DAYS, 90),
    },
  };
}
