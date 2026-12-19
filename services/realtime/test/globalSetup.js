const { startPostgres, startRedis } = require('../../../tests/support/infra');

module.exports = async () => {
  if (!process.env.TEST_DATABASE_URL) {
    const pg = await startPostgres();
    globalThis.__realtimePg = pg;
    process.env.TEST_DATABASE_URL = pg.url;
    process.env.TEST_DATABASE_POOL_MAX = String(pg.poolMax);
  }
  if (!process.env.TEST_REDIS_URL) {
    const redis = await startRedis();
    globalThis.__realtimeRedis = redis;
    process.env.TEST_REDIS_URL = redis.url;
  }
};
