import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createLoginGuard } = createRequire(import.meta.url)('../../lib/loginAttempts.js');

test('locks a login key after repeated failures and clears after success', () => {
  const guard = createLoginGuard({ max: 3, lockMs: 1000 });
  const key = 'user@example.com|127.0.0.1';
  guard.failure(key, 0);
  guard.failure(key, 0);
  guard.assert(key, 0);
  guard.failure(key, 0);
  assert.throws(() => guard.assert(key, 500), (error) => error.code === 'ACCOUNT_LOCKED');
  guard.assert(key, 1000);
  guard.failure(key, 2000);
  guard.success(key);
  guard.assert(key, 2000);
});
