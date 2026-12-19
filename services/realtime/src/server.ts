import path from 'path';
import dotenv from 'dotenv';
import { createApp } from './app';
import { loadConfig } from './config';
import { createLogger } from './logger';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

async function main() {
  const log = createLogger();
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    log.error('invalid configuration', { error: (error as Error).message });
    process.exit(1);
  }
  if (config.env === 'production' && !config.turn.secret) log.warn('TURN_SECRET is not set; calls behind symmetric NATs will fail');
  if (config.allowDevTokens) log.warn('ALLOW_DEV_TOKENS is enabled; /api/dev/login issues tokens without a password');

  // The Socket.IO Redis adapter publishes without awaiting; during a Redis outage those
  // rejections must be logged, not crash every connected user's session.
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', { error: reason instanceof Error ? reason.message : String(reason) });
  });

  const app = createApp({ config, log, background: true });
  const port = await app.listen();
  log.info('realtime service listening', { port, env: config.env, media: config.media.driver });

  const shutdown = async (signal: string) => {
    log.info('shutting down', { signal });
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
    await app.close().catch((error) => log.error('shutdown error', { error: (error as Error).message }));
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(JSON.stringify({ level: 'error', msg: 'realtime failed to start', error: error?.message }));
  process.exit(1);
});
