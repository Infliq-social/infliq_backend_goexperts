/**
 * In-process login lockout. Each API process keeps its own counters.
 * A shared Redis counter is the production follow-up when Redis is available.
 */
function createLoginGuard(options = {}) {
  const max = options.max || 8;
  const lockMs = options.lockMs || 15 * 60 * 1000;
  const rows = new Map();

  return {
    assert(key, now = Date.now()) {
      const row = rows.get(key);
      if (row && row.lockedUntil > now) {
        const error = new Error('Too many login attempts. Try again later.');
        error.status = 429;
        error.code = 'ACCOUNT_LOCKED';
        throw error;
      }
    },
    failure(key, now = Date.now()) {
      const row = rows.get(key) || { count: 0, lockedUntil: 0 };
      if (row.lockedUntil > now) return;
      row.count += 1;
      if (row.count >= max) {
        row.lockedUntil = now + lockMs;
        row.count = 0;
      }
      rows.set(key, row);
    },
    success(key) {
      rows.delete(key);
    },
  };
}

module.exports = { createLoginGuard };
