/**
 * Starts a real PostgreSQL cluster and a real Redis server for local development.
 *
 * Homebrew has no bottle for this macOS, and Docker is not installed. The processes
 * are the official Postgres binary shipped by embedded-postgres and the Redis
 * binary downloaded by redis-memory-server. Data is kept under backend/data.
 *
 *   node scripts/local-infra.mjs
 *
 * The process stays in the foreground. Stopping it stops both servers.
 * Passwords are read from backend/.env and are not printed.
 */
import dotenv from 'dotenv';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import EmbeddedPostgres from 'embedded-postgres';
import { RedisBinary } from 'redis-memory-server';

dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env') });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pgDir = path.join(root, 'data', 'pg');
const redisDir = path.join(root, 'data', 'redis');
const pgPort = Number(process.env.DB_PORT || 5432);
const redisPort = Number(process.env.REDIS_PORT || 6379);
const dbName = process.env.DB_NAME || 'infliq';
const dbUser = process.env.DB_USER || 'postgres';
const dbPassword = process.env.DB_PASSWORD || '';

let postgres;
let redisProcess;

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

export async function startPostgres() {
  if (!dbPassword) {
    throw new Error('DB_PASSWORD must be set in backend/.env. Refusing to invent a database password.');
  }
  if (await portOpen(pgPort)) return { alreadyRunning: true, port: pgPort };
  fs.mkdirSync(pgDir, { recursive: true });
  postgres = new EmbeddedPostgres({
    databaseDir: pgDir,
    user: dbUser,
    password: dbPassword,
    port: pgPort,
    persistent: true,
    autoRehydrateSymlinks: true,
    onLog: () => {},
  });
  if (!fs.existsSync(path.join(pgDir, 'PG_VERSION'))) {
    await postgres.initialise();
  }
  await postgres.start();
  try {
    await postgres.createDatabase(dbName);
  } catch (error) {
    if (!/already exists/i.test(String(error && error.message ? error.message : error))) throw error;
  }
  return { alreadyRunning: false, port: pgPort };
}

export async function stopPostgres() {
  if (postgres) {
    await postgres.stop();
    postgres = undefined;
  }
}

export async function startRedis() {
  if (await portOpen(redisPort)) return { alreadyRunning: true, port: redisPort };
  fs.mkdirSync(redisDir, { recursive: true });
  const binary = await RedisBinary.getPath();
  const configPath = path.join(redisDir, 'redis.conf');
  fs.writeFileSync(configPath, [
    'bind 127.0.0.1',
    `port ${redisPort}`,
    'appendonly yes',
    `dir ${redisDir}`,
    'daemonize no',
    'protected-mode yes',
    'save 60 1',
    '',
  ].join('\n'));
  redisProcess = spawn(binary, [configPath], { stdio: 'ignore' });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await portOpen(redisPort)) return { alreadyRunning: false, port: redisPort, binary };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Redis did not accept connections on 127.0.0.1:${redisPort}`);
}

export async function stopRedis() {
  if (redisProcess && redisProcess.exitCode == null) {
    redisProcess.kill('SIGTERM');
    redisProcess = undefined;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const pg = await startPostgres();
    const redis = await startRedis();
    console.log(JSON.stringify({ ready: true, postgres: pg, redis: { alreadyRunning: redis.alreadyRunning, port: redis.port } }));
  } catch (error) {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  }
  const shutdown = async () => {
    await stopPostgres();
    await stopRedis();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
}
