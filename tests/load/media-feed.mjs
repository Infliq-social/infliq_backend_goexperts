/**
 * Short local load sample against the JSON media API.
 * Run: node tests/load/media-feed.mjs
 */
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import jwt from 'jsonwebtoken';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = 3098;
const secret = 'audit-only-secret-not-for-deployment-32';
const base = `http://127.0.0.1:${port}`;
const token = jwt.sign({ userId: 'load-reader', username: 'load', name: 'Load' }, secret, { algorithm: 'HS256', expiresIn: '10m' });

const child = spawn(process.execPath, ['dev-media-server.mjs'], {
  cwd: root,
  env: { ...process.env, PORT: String(port), JWT_SECRET: secret, NODE_ENV: 'test' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitForHealth() {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // still binding
    }
    if (child.exitCode != null) throw new Error('media server exited');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('health check timed out');
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function hammer(pathname, headers, ms) {
  const samples = [];
  let failures = 0;
  const deadline = Date.now() + ms;
  async function worker() {
    while (Date.now() < deadline) {
      const started = performance.now();
      try {
        const response = await fetch(`${base}${pathname}`, { headers });
        if (!response.ok) failures += 1;
        await response.arrayBuffer();
      } catch {
        failures += 1;
      }
      samples.push(performance.now() - started);
    }
  }
  await Promise.all(Array.from({ length: 20 }, () => worker()));
  return { samples, failures };
}

try {
  await waitForHealth();
  const health = await hammer('/health', {}, 3000);
  const feed = await hammer('/api/posts/feed?limit=20&offset=0', { Authorization: `Bearer ${token}` }, 3000);
  const report = (name, result) => ({
    name,
    requests: result.samples.length,
    failures: result.failures,
    p50ms: Number(percentile(result.samples, 50).toFixed(2)),
    p95ms: Number(percentile(result.samples, 95).toFixed(2)),
  });
  console.log(JSON.stringify({ concurrency: 20, windowMs: 3000, health: report('health', health), feed: report('feed', feed) }));
} finally {
  child.kill('SIGTERM');
}
