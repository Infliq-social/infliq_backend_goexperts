type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Logger = {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
};

// Never log message bodies, tokens, SDP or candidates.
const REDACT = new Set(['body', 'text', 'token', 'accessToken', 'authorization', 'sdp', 'candidate', 'payload', 'password', 'credential']);

function clean(fields?: Record<string, unknown>) {
  if (!fields) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) out[key] = REDACT.has(key) ? '[redacted]' : value;
  return out;
}

export function createLogger(minimum: Level = (process.env.LOG_LEVEL as Level) || 'info', sink = console): Logger {
  const write = (level: Level, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < (ORDER[minimum] ?? 20)) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level, svc: 'realtime', msg: message, ...clean(fields) });
    if (level === 'error') sink.error(line);
    else if (level === 'warn') sink.warn(line);
    else sink.log(line);
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
  };
}
