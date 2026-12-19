/**
 * Runs the realtime service for local phone testing without Docker:
 * Postgres (PGlite, persisted in backend/data/pglite) and Redis (redis-memory-server),
 * migrations, then the service on 0.0.0.0:3005 with dev logins enabled.
 *
 * Development only. PGlite is single-connection, so throughput is limited.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { startPostgres, startRedis } = require('../tests/support/infra');

function lanAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return 'localhost';
}

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Embedded mode is for development only.');
  const dataDir = path.join(__dirname, '..', 'data', 'pglite');
  fs.mkdirSync(dataDir, { recursive: true });
  const pg = await startPostgres({ dataDir });
  const redis = await startRedis();
  process.env.DATABASE_URL = pg.url;
  process.env.DB_POOL_MAX = String(pg.poolMax);
  process.env.REDIS_URL = redis.url;
  process.env.ALLOW_DEV_TOKENS = 'true';
  const port = process.env.REALTIME_PORT || '3005';
  process.env.REALTIME_PUBLIC_URL = process.env.REALTIME_PUBLIC_URL || `http://${lanAddress()}:${port}`;

  const knex = require('knex')({ client: 'pg', connection: pg.url, pool: { min: 0, max: 1 } });
  const [, applied] = await knex.migrate.latest({ directory: path.join(__dirname, '..', 'database', 'migrations') });
  await knex.destroy();
  console.log(JSON.stringify({ msg: 'embedded infra ready', migrationsApplied: applied.length, publicUrl: process.env.REALTIME_PUBLIC_URL }));

  const stop = async () => {
    await redis.stop().catch(() => {});
    await pg.stop().catch(() => {});
  };
  process.once('exit', () => void stop());

  require('ts-node').register({ transpileOnly: true, project: path.join(__dirname, '..', 'services', 'realtime', 'tsconfig.json') });
  require('../services/realtime/src/server.ts');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
