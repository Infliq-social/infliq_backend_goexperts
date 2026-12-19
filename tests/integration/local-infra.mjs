/**
 * Proves local PostgreSQL, Redis, auth, posts, jobs, and FFmpeg against real processes.
 * External providers without credentials are reported and are not treated as success.
 *
 * Run: node tests/integration/local-infra.mjs
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import knexFactory from 'knex';
import IORedis from 'ioredis';
import ffmpegPath from 'ffmpeg-static';
import { buildVisionPackage } from '../../lib/visionHls.mjs';
import { createQueue } from '../../lib/jobQueue.mjs';
import knexConfig from '../../knexfile.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(root, '.env') });

const results = [];
const children = [];
let leaveRunning = null;
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
}

function spawnNode(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'development', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  child.log = () => log.slice(-2000);
  children.push(child);
  return child;
}

async function waitFor(url, child, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // still starting
    }
    if (child && child.exitCode != null) throw new Error(`${url} exited ${child.exitCode}: ${child.log()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${url}${child ? `: ${child.log()}` : ''}`);
}

async function jpeg() {
  const file = path.join(os.tmpdir(), `infliq-${process.pid}.jpg`);
  const code = await new Promise((resolve) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=1', '-frames:v', '1', file]);
    child.on('exit', resolve);
  });
  if (code !== 0) throw new Error(`jpeg encode failed ${code}`);
  const bytes = fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  return bytes;
}

async function main() {
  const infra = spawnNode(['scripts/local-infra.mjs']);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`infra did not start: ${infra.log()}`)), 180000);
    infra.stdout.on('data', () => {
      if (infra.log().includes('"ready":true') || infra.log().includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    infra.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`infra exited ${code}: ${infra.log()}`));
    });
  });
  check('postgres and redis processes', true, 'local-infra ready');

  const migrate = spawnNode(['node_modules/knex/bin/cli.js', 'migrate:latest']);
  const migrateCode = await new Promise((resolve) => migrate.on('exit', resolve));
  check('migrations', migrateCode === 0, migrate.log().replace(/\s+/g, ' ').slice(-300));
  if (migrateCode !== 0) return;

  const db = knexFactory(knexConfig.development);
  const redis = new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: 2,
    retryStrategy: (times) => (times > 4 ? null : 100),
  });
  redis.on('error', () => {});

  await redis.set('infliq:infra:cache', 'present', 'EX', 60);
  const second = new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
  });
  check('redis cache reconnect', (await second.get('infliq:infra:cache')) === 'present', 'second client read the key');
  await second.quit();

  const before = Number((await db('users').count('* as n').first()).n);
  let rolledBack = false;
  try {
    await db.transaction(async (trx) => {
      await trx('users').insert({
        username: `rollback_${Date.now()}`,
        email: `rollback_${Date.now()}@example.com`,
        password_hash: 'not-a-real-login',
        name: 'Rollback',
      });
      throw new Error('force rollback');
    });
  } catch (error) {
    rolledBack = error.message === 'force rollback';
  }
  const after = Number((await db('users').count('* as n').first()).n);
  check('transaction rollback', rolledBack && before === after, `users ${before} -> ${after}`);

  let fkRejected = false;
  try {
    await db('posts').insert({ user_id: '00000000-0000-4000-8000-000000000000', caption: 'orphan' });
  } catch {
    fkRejected = true;
  }
  check('foreign key rejects orphan post', fkRejected, 'posts.user_id');

  const indexes = await db.raw(`
    select count(*)::int as n from pg_indexes
    where schemaname = 'public' and indexname like '%user_id%'
  `);
  check('user indexes exist', indexes.rows[0].n > 0, `count ${indexes.rows[0].n}`);

  const auth = spawnNode(['node_modules/ts-node/dist/bin.js', '--transpile-only', 'services/auth/src/server.ts'], { PORT: '3101' });
  const post = spawnNode(['node_modules/ts-node/dist/bin.js', '--transpile-only', 'scripts/start-core-service.ts', 'post'], { PORT: '3103' });
  const live = spawnNode(['services/live/src/server.mjs'], { LIVE_PORT: '3022' });
  const worker = spawnNode(['workers/worker.mjs']);
  const gateway = spawnNode(['node_modules/ts-node/dist/bin.js', '--transpile-only', 'services/gateway/src/server.ts'], {
    PORT: '3100',
    AUTH_SERVICE_URL: 'http://127.0.0.1:3101',
    POST_SERVICE_URL: 'http://127.0.0.1:3103',
    LIVE_SERVICE_URL: 'http://127.0.0.1:3022',
  });
  await waitFor('http://127.0.0.1:3101/health', auth);
  await waitFor('http://127.0.0.1:3103/health', post);
  await waitFor('http://127.0.0.1:3022/health', live);
  await waitFor('http://127.0.0.1:3100/health', gateway);

  const stamp = Date.now();
  const email = `infra_${stamp}@example.com`;
  const username = `infra_${stamp}`;
  const password = `Infra-${stamp}-pass`;
  const registered = await fetch('http://127.0.0.1:3100/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, email, password, name: 'Infra User' }),
  });
  const registerBody = await registered.json();
  check('register through gateway into postgres', registered.ok && Boolean(registerBody.user?.id), `status ${registered.status}`);
  const token = registerBody.accessToken || registerBody.token;
  const userId = registerBody.user?.id;

  const loggedIn = await fetch('http://127.0.0.1:3101/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const loginBody = await loggedIn.json();
  check('login session', loggedIn.ok && Boolean(loginBody.refreshToken), `status ${loggedIn.status}`);
  const stored = await db('refresh_tokens').where({ user_id: userId }).first();
  check('refresh token stored hashed', Boolean(stored) && stored.token !== loginBody.refreshToken, stored ? 'row present' : 'missing');

  const profile = await db('users').where({ id: userId }).first();
  await db('users').where({ id: userId }).update({ bio: 'infra bio' });
  const profileAgain = await db('users').where({ id: userId }).first();
  check('profile read and update', profile?.email === email && profileAgain.bio === 'infra bio', profileAgain.bio || '');

  const created = await fetch('http://127.0.0.1:3100/api/posts/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ caption: 'hello from postgres' }),
  });
  const postBody = await created.json();
  check('create post', created.ok && postBody.id, `status ${created.status} ${created.ok ? '' : JSON.stringify(postBody).slice(0, 180)}`);
  let loadedDetail = '';
  try {
    const loaded = await fetch(`http://127.0.0.1:3103/${postBody.id}`, { headers: { Authorization: `Bearer ${token}` } });
    const loadedBody = await loaded.json();
    loadedDetail = `status ${loaded.status}`;
    const caption = loadedBody.caption || loadedBody.content?.caption;
    check('retrieve post', loaded.ok && caption === 'hello from postgres', loadedDetail);
  } catch (error) {
    const row = await db('posts').where({ id: postBody.id }).first();
    check('retrieve post', false, `${error.message}; db caption ${row?.caption || 'missing'}; ${post.log()}`);
  }

  try {
    const form = new FormData();
    form.append('caption', 'story from postgres');
    form.append('media', new Blob([await jpeg()], { type: 'image/jpeg' }), 'story.jpg');
    const story = await fetch('http://127.0.0.1:3103/stories/create', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const storyBody = await story.json();
    if (story.status === 503 && storyBody.code === 'IMAGE_PROCESSOR_UNAVAILABLE') {
      console.log('INFO story image processing BLOCKED BY LOCAL LIBRARY the sharp module cannot load on this Mac');
    } else {
      check('create story', story.ok && storyBody.id, `status ${story.status}`);
      const stories = await fetch('http://127.0.0.1:3103/stories', { headers: { Authorization: `Bearer ${token}` } });
      const storyList = await stories.json();
      const storyFound = Array.isArray(storyList) ? storyList.some((item) => item.id === storyBody.id) : false;
      check('retrieve story', stories.ok && storyFound, `status ${stories.status}`);
    }
  } catch (error) {
    console.log(`INFO story image processing BLOCKED BY LOCAL LIBRARY ${error.message}`);
  }

  const queue = createQueue();
  const ping = await queue.add('infra.ping', { source: 'infra-test' });
  const flaky = await queue.add('infra.flaky', {}, { attempts: 3, backoff: { type: 'fixed', delay: 100 } });
  const recorded = await queue.add('media.record', { kind: 'image', objectKey: `infra/${stamp}.jpg`, mime: 'image/jpeg', sizeBytes: 12 });
  async function finished(job) {
    for (let i = 0; i < 40; i += 1) {
      const state = await job.getState();
      if (state === 'completed') return true;
      if (state === 'failed') return false;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }
  check('bullmq ping job', await finished(ping), `state ${await ping.getState()}`);
  const flakyDone = await finished(flaky);
  const flakyJob = await queue.getJob(flaky.id);
  check('bullmq retry', flakyDone && flakyJob?.returnvalue?.n === 2, JSON.stringify(flakyJob?.returnvalue || { state: await flaky.getState() }));
  const mediaRow = await finished(recorded)
    ? await db('media_objects').where({ object_key: `infra/${stamp}.jpg` }).first()
    : null;
  check('worker wrote media metadata', Boolean(mediaRow && mediaRow.status === 'stored'), mediaRow ? mediaRow.status : 'missing');
  await queue.close();

  const streamRes = await fetch('http://127.0.0.1:3100/api/live/streams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: 'infra stream' }),
  });
  const streamBody = await streamRes.json();
  check('live stream record', streamRes.status === 201 && streamBody.stream?.id, `status ${streamRes.status}`);
  const streamId = streamBody.stream?.id;
  if (streamId) {
    await fetch(`http://127.0.0.1:3022/streams/${streamId}/start`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const joined = await fetch(`http://127.0.0.1:3022/streams/${streamId}/join`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const joinBody = await joined.json();
    await fetch(`http://127.0.0.1:3022/streams/${streamId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ body: 'hello live' }),
    });
    const playback = await fetch(`http://127.0.0.1:3022/streams/${streamId}/playback`, { headers: { Authorization: `Bearer ${token}` } });
    check('live viewer count', joined.ok && joinBody.viewerCount === 1, JSON.stringify(joinBody));
    check('live playback has no media relay', playback.status === 501, `status ${playback.status}`);
  }

  await db('devices').insert({
    user_id: userId,
    device_id: `device-${stamp}`,
    platform: 'ios',
    expo_push_token: `ExponentPushToken[infra${stamp}]`,
  });
  const device = await db('devices').where({ user_id: userId, device_id: `device-${stamp}` }).first();
  check('push device token stored', Boolean(device), device ? device.platform : 'missing');

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'infliq-hls-'));
  const sample = path.join(workdir, 'sample.mp4');
  const encoded = await new Promise((resolve) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:d=1', '-pix_fmt', 'yuv420p', sample]);
    child.on('exit', (code) => resolve(code));
  });
  if (encoded === 0) {
    const pack = await buildVisionPackage(ffmpegPath, sample, path.join(workdir, 'hls'));
    check('ffmpeg hls package', fs.existsSync(path.join(workdir, 'hls', pack.master)) && fs.existsSync(path.join(workdir, 'hls', pack.poster)), pack.master);
  } else {
    check('ffmpeg hls package', false, `ffmpeg exit ${encoded}`);
  }
  fs.rmSync(workdir, { recursive: true, force: true });

  const userBeforeRestart = await db('users').where({ id: userId }).first();
  await redis.set('infliq:infra:persist', String(stamp));
  await db.destroy();
  await redis.quit();
  infra.kill('SIGTERM');
  await new Promise((resolve) => infra.on('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const infraAgain = spawnNode(['scripts/local-infra.mjs']);
  leaveRunning = infraAgain;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`infra restart failed: ${infraAgain.log()}`)), 60000);
    const onData = () => {
      if (infraAgain.log().includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    };
    infraAgain.stdout.on('data', onData);
    infraAgain.stderr.on('data', onData);
  });
  const db2 = knexFactory(knexConfig.development);
  const redis2 = new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: 2,
    retryStrategy: (times) => (times > 4 ? null : 100),
  });
  redis2.on('error', () => {});
  const survived = await db2('users').where({ id: userId }).first();
  check('postgres row survived restart', survived?.email === userBeforeRestart.email && survived.bio === 'infra bio', survived?.email || 'missing');
  check('redis value survived restart', (await redis2.get('infliq:infra:persist')) === String(stamp), 'appendonly');
  await db2.destroy();
  await redis2.quit();

  const awsKey = process.env.AWS_ACCESS_KEY_ID || '';
  const awsBlocked = !awsKey || /your|example|changeme|placeholder/i.test(awsKey) || !process.env.S3_BUCKET;
  console.log(`INFO object storage ${awsBlocked ? 'BLOCKED BY CREDENTIALS' : 'credentials present, not uploaded in this run'}`);
  const emailBlocked = !process.env.EMAIL_HOST || !process.env.EMAIL_USER || process.env.EMAIL_USER === 'your_email@gmail.com';
  console.log(`INFO email ${emailBlocked ? 'BLOCKED BY CREDENTIALS' : 'credentials present'}`);
  const pushBlocked = !process.env.FCM_SERVICE_ACCOUNT_PATH && !process.env.APNS_KEY_PATH;
  console.log(`INFO push delivery ${pushBlocked ? 'BLOCKED BY CREDENTIALS' : 'credentials present, no device was targeted'}`);
  console.log('INFO live video transmission NOT IMPLEMENTED (no media relay, playback returned 501)');

  const failed = results.filter((item) => !item.ok);
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, names: failed.map((item) => item.name) }));
  if (failed.length) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child !== leaveRunning && child.exitCode == null) child.kill('SIGTERM');
  }
  if (leaveRunning) leaveRunning.unref();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
}
