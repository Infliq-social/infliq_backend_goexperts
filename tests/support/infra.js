/**
 * Real Postgres and Redis for integration tests and local development.
 *
 * Uses TEST_DATABASE_URL / TEST_REDIS_URL when set (for example the docker compose
 * dev profile). Otherwise starts PGlite (the Postgres engine compiled to WASM) behind
 * its wire-protocol server, and a Redis binary built by redis-memory-server.
 */
const net = require('net');

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function startPostgres({ dataDir, port: fixedPort } = {}) {
  if (process.env.TEST_DATABASE_URL) {
    return { url: process.env.TEST_DATABASE_URL, poolMax: Number(process.env.TEST_DATABASE_POOL_MAX) || 10, stop: async () => {} };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
  const db = await PGlite.create(dataDir);
  const port = fixedPort || (await freePort());
  // PGlite is a single session: connections would share one transaction, so allow one.
  const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 1 });
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    poolMax: 1,
    stop: async () => {
      await server.stop();
      await db.close();
    },
  };
}

async function startRedis() {
  if (process.env.TEST_REDIS_URL) return { url: process.env.TEST_REDIS_URL, stop: async () => {} };
  const { RedisMemoryServer } = require('redis-memory-server');
  const server = await RedisMemoryServer.create();
  const host = await server.getHost();
  const port = await server.getPort();
  return { url: `redis://${host}:${port}`, stop: () => server.stop() };
}

module.exports = { startPostgres, startRedis, freePort };
