/**
 * Boots the media API on a spare port, exercises two accounts, then restores the JSON store.
 * Run: node tests/integration/media-social.mjs
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import jwt from 'jsonwebtoken';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const storePath = path.join(root, 'data', 'dev-store.json');
const port = 3099;
const secret = 'audit-only-secret-not-for-deployment-32';
const base = `http://127.0.0.1:${port}`;

function token(userId, username, name) {
  return jwt.sign({ userId, username, name }, secret, { algorithm: 'HS256', expiresIn: '10m' });
}

async function waitForHealth(child) {
  const started = Date.now();
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // Server is still binding.
    }
    if (child.exitCode != null) throw new Error(`media server exited ${child.exitCode}: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`health check timed out: ${log}`);
}

const jpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'),
  Buffer.alloc(64, 0),
]);

const snapshot = fs.existsSync(storePath) ? fs.readFileSync(storePath) : null;
const createdFiles = [];
const child = spawn(process.execPath, ['dev-media-server.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    JWT_SECRET: secret,
    PORT: String(port),
    ALLOW_DEV_TOKENS: 'false',
    NODE_ENV: 'development',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
}

try {
  await waitForHealth(child);
  const alice = token('audit-alice', 'alice', 'Alice');
  const bob = token('audit-bob', 'bob', 'Bob');

  const anon = await fetch(`${base}/api/posts/audit-missing/like`, { method: 'POST' });
  check('like requires auth', anon.status === 401, `status ${anon.status}`);

  const form = new FormData();
  form.append('caption', 'audit image #infliq');
  form.append('hashtags', JSON.stringify(['infliq']));
  form.append('media', new Blob([jpeg], { type: 'image/jpeg' }), 'audit.jpg');
  const created = await fetch(`${base}/api/posts/create`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice}` },
    body: form,
  });
  const post = await created.json();
  check('image upload', created.status === 200 && post.id && post.media?.[0]?.url, `status ${created.status}`);

  const multi = new FormData();
  multi.append('caption', 'two images');
  multi.append('media', new Blob([jpeg], { type: 'image/jpeg' }), 'one.jpg');
  multi.append('media', new Blob([jpeg], { type: 'image/jpeg' }), 'two.jpg');
  const multiRes = await fetch(`${base}/api/posts/create`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice}` },
    body: multi,
  });
  const multiPost = await multiRes.json();
  check('two images in one post', multiRes.status === 200 && multiPost.media?.length === 2, `status ${multiRes.status} files ${multiPost.media?.length}`);
  for (const item of multiPost.media || []) {
    if (item?.url) createdFiles.push(path.join(root, String(item.url).replace(/^\//, '')));
  }
  if (post.media?.[0]?.url) {
    const relative = String(post.media[0].url).replace(/^\//, '');
    createdFiles.push(path.join(root, relative));
    const file = await fetch(`${base}${post.media[0].url}`);
    check('uploaded bytes are fetchable', file.ok && file.headers.get('content-type') === 'image/jpeg', `status ${file.status} type ${file.headers.get('content-type')}`);
  }

  const liked = await fetch(`${base}/api/posts/${post.id}/like`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` } });
  const likeBody = await liked.json();
  check('bob likes alice post', liked.ok && likeBody.likesCount === 1, JSON.stringify(likeBody));

  const comment = await fetch(`${base}/api/posts/${post.id}/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'hello from bob' }),
  });
  const commentBody = await comment.json();
  check('bob comments', comment.status === 201 && commentBody.text === 'hello from bob', JSON.stringify(commentBody));

  const feed = await fetch(`${base}/api/posts/feed?limit=20&offset=0`, { headers: { Authorization: `Bearer ${bob}` } });
  const feedBody = await feed.json();
  const found = Array.isArray(feedBody) && feedBody.find((item) => item.id === post.id);
  check('feed returns persisted like and comment', Boolean(found && found.liked && found.likesCount === 1 && found.comments?.[0]?.text === 'hello from bob'), found ? `likes ${found.likesCount}` : 'missing');

  const storyForm = new FormData();
  storyForm.append('caption', 'alice story');
  storyForm.append('media', new Blob([jpeg], { type: 'image/jpeg' }), 'story.jpg');
  const story = await fetch(`${base}/api/stories/create`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice}` },
    body: storyForm,
  });
  const storyBody = await story.json();
  check('story upload', story.ok && storyBody.id, `status ${story.status}`);
  if (storyBody.media?.url) createdFiles.push(path.join(root, String(storyBody.media.url).replace(/^\//, '')));

  const beforeFollow = await fetch(`${base}/api/stories`, { headers: { Authorization: `Bearer ${bob}` } });
  const beforeList = await beforeFollow.json();
  check('bob cannot see story before follow', Array.isArray(beforeList) && !beforeList.some((item) => item.id === storyBody.id), `count ${beforeList.length}`);

  const follow = await fetch(`${base}/api/users/follow/audit-alice`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` } });
  check('bob follows alice', follow.ok, `status ${follow.status}`);
  const afterFollow = await fetch(`${base}/api/stories`, { headers: { Authorization: `Bearer ${bob}` } });
  const afterList = await afterFollow.json();
  check('bob sees story after follow', Array.isArray(afterList) && afterList.some((item) => item.id === storyBody.id), `count ${afterList.length}`);

  const forbidden = await fetch(`${base}/api/posts/${post.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${bob}` } });
  check('bob cannot delete alice post', forbidden.status === 403, `status ${forbidden.status}`);
  const removed = await fetch(`${base}/api/posts/${post.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${alice}` } });
  check('alice deletes her post', removed.ok, `status ${removed.status}`);

  const reset = await fetch(`${base}/api/users/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@b.com' }),
  });
  check('password reset is not faked', reset.status === 503, `status ${reset.status}`);
} catch (error) {
  check('harness', false, error instanceof Error ? error.message : String(error));
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
  if (snapshot) fs.writeFileSync(storePath, snapshot);
  else if (fs.existsSync(storePath)) fs.rmSync(storePath);
  for (const file of createdFiles) fs.rmSync(file, { force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`MEDIA_SOCIAL ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
