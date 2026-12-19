import dotenv from 'dotenv';
import APIGateway from './index';
import { ServiceConfig } from '../../../shared/types';

// Load environment variables
dotenv.config();

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  console.error('JWT_SECRET must be set; refusing to verify tokens with a default secret.');
  process.exit(1);
}
if (/^your[-_ ]/i.test(jwtSecret) || jwtSecret.length < 32) {
  if (process.env.NODE_ENV === 'production') {
    console.error('JWT_SECRET is a placeholder or shorter than 32 characters. Refusing to start in production.');
    process.exit(1);
  }
  console.warn('JWT_SECRET looks like a placeholder or is shorter than 32 characters. Replace it before any shared deployment.');
}
if (process.env.NODE_ENV === 'production' && !process.env.DB_PASSWORD) {
  console.error('DB_PASSWORD must be set in production.');
  process.exit(1);
}

const config: ServiceConfig = {
  name: 'API Gateway',
  port: parseInt(process.env.PORT || '3000'),
  version: process.env.npm_package_version || '1.0.0',
  environment: (process.env.NODE_ENV as 'development' | 'staging' | 'production') || 'development',
  database: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'infliq',
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    ssl: process.env.DB_SSL === 'true',
    pool: {
      min: parseInt(process.env.DB_POOL_MIN || '2'),
      max: parseInt(process.env.DB_POOL_MAX || '10')
    }
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379'),
    password: process.env.REDIS_PASSWORD,
    db: parseInt(process.env.REDIS_DB || '0'),
    retryDelayOnFailover: parseInt(process.env.REDIS_RETRY_DELAY || '100'),
    maxRetriesPerRequest: parseInt(process.env.REDIS_MAX_RETRIES || '3')
  },
  jwt: {
    secret: jwtSecret,
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d'
  }
};

// Initialize and start the API Gateway
const gateway = new APIGateway(config);
gateway.start();
