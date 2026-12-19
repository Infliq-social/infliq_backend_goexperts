/**
 * BullMQ queue used by local and production workers.
 * Requires a real Redis. maxRetriesPerRequest must stay null for BullMQ.
 */
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';

export const QUEUE_NAME = 'infliq';

export function redisConnection() {
  const url = process.env.REDIS_URL;
  if (url) {
    return new IORedis(url, { maxRetriesPerRequest: null });
  }
  return new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: null,
  });
}

export function createQueue(connection = redisConnection()) {
  return new Queue(QUEUE_NAME, { connection });
}

export function createWorker(processor, connection = redisConnection()) {
  return new Worker(QUEUE_NAME, processor, {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 2),
  });
}
