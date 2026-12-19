/**
 * Processes infliq queue jobs. Run: node workers/worker.mjs
 * Jobs:
 *   infra.ping          returns a timestamp
 *   media.record        inserts a media_objects row when Postgres is configured
 */
import dotenv from 'dotenv';
import knexFactory from 'knex';
import knexConfig from '../knexfile.js';
import { createWorker, redisConnection } from '../lib/jobQueue.mjs';

dotenv.config();

const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);

async function handle(job) {
  if (job.name === 'infra.ping') {
    return { ok: true, at: new Date().toISOString() };
  }
  if (job.name === 'infra.flaky') {
    const counter = redisConnection();
    try {
      const seen = await counter.incr(`infliq:test:flaky:${job.id}`);
      if (seen < 2) throw new Error('retry me');
      return { ok: true, n: seen };
    } finally {
      counter.disconnect();
    }
  }
  if (job.name === 'media.record') {
    const { ownerId, kind, objectKey, mime, sizeBytes, bucket } = job.data || {};
    if (!objectKey || !kind) throw new Error('media.record requires kind and objectKey');
    const [row] = await db('media_objects')
      .insert({
        owner_id: ownerId || null,
        kind,
        status: 'stored',
        bucket: bucket || null,
        object_key: objectKey,
        mime: mime || null,
        size_bytes: sizeBytes || null,
      })
      .returning(['id', 'object_key', 'status']);
    return row;
  }
  throw new Error(`Unknown job ${job.name}`);
}

const worker = createWorker(handle);
worker.on('failed', (job, error) => {
  console.error(JSON.stringify({ job: job?.name, id: job?.id, attempts: job?.attemptsMade, error: error.message }));
});
worker.on('ready', () => {
  console.log(JSON.stringify({ worker: 'infliq', status: 'ready' }));
});

async function shutdown() {
  await worker.close();
  await db.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
