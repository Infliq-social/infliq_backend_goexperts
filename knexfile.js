require('dotenv').config({ path: require('path').join(__dirname, '.env') });

function connection() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || 'infliq',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : false,
  };
}

const base = {
  client: 'pg',
  connection: connection(),
  pool: {
    min: Number(process.env.DB_POOL_MIN || 0),
    max: Number(process.env.DB_POOL_MAX || 10),
  },
  migrations: {
    directory: require('path').join(__dirname, 'database', 'migrations'),
    tableName: 'knex_migrations',
  },
};

module.exports = { development: base, test: base, production: base };
