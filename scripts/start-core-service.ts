import dotenv from 'dotenv';
import { ServiceConfig } from '../shared/types';

dotenv.config();

const which = process.argv[2];
const services = {
  user: { load: () => require('../services/user/src/index').default, port: 3002, name: 'User Service' },
  post: { load: () => require('../services/post/src/index').default, port: 3003, name: 'Post Service' },
  feed: { load: () => require('../services/feed/src/index').default, port: 3004, name: 'Feed Service' },
} as const;

const selected = services[which as keyof typeof services];
if (!selected) {
  console.error('Usage: ts-node scripts/start-core-service.ts <user|post|feed>');
  process.exit(1);
}

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  console.error('JWT_SECRET must be set');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !process.env.DB_PASSWORD && !process.env.DATABASE_URL) {
  console.error('DB_PASSWORD or DATABASE_URL is required in production');
  process.exit(1);
}

const config: ServiceConfig = {
  name: selected.name,
  port: parseInt(process.env.PORT || String(selected.port), 10),
  version: process.env.npm_package_version || '1.0.0',
  environment: (process.env.NODE_ENV as 'development' | 'staging' | 'production') || 'development',
  database: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'infliq',
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    ssl: process.env.DB_SSL === 'true',
    pool: {
      min: parseInt(process.env.DB_POOL_MIN || '2', 10),
      max: parseInt(process.env.DB_POOL_MAX || '10', 10),
    },
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
    db: parseInt(process.env.REDIS_DB || '0', 10),
    retryDelayOnFailover: 100,
    maxRetriesPerRequest: 3,
  },
  jwt: {
    secret: jwtSecret,
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },
};

const Service = selected.load();
new Service(config).start();
