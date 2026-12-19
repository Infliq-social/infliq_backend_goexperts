import dotenv from 'dotenv';
import path from 'path';
import DebateSignalingService from './index';
import { ServiceConfig } from '../../../shared/types';

// Load environment variables
dotenv.config({ path: path.join(__dirname, '../../../.env') });

if (process.env.NODE_ENV === 'production' && !process.env.DB_PASSWORD) {
  console.error('DB_PASSWORD must be set in production.');
  process.exit(1);
}

const config: ServiceConfig = {
  name: 'Debate Signaling Service',
  port: parseInt(process.env.DEBATE_SIGNALING_SERVICE_PORT || process.env.PORT || '3019'),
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
      max: parseInt(process.env.DB_POOL_MAX || '10'),
    },
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379'),
    password: process.env.REDIS_PASSWORD,
    db: parseInt(process.env.REDIS_DB || '0'),
    retryDelayOnFailover: parseInt(process.env.REDIS_RETRY_DELAY || '100'),
    maxRetriesPerRequest: parseInt(process.env.REDIS_MAX_RETRIES || '3'),
  },
};

// Initialize and start the Debate Signaling Service
const debateSignalingService = new DebateSignalingService(config);
debateSignalingService.start();

