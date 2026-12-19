import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jwtSecretIsWeak } from '../../lib/secretChecks.mjs';

test('placeholder and short JWT secrets are weak', () => {
  assert.equal(jwtSecretIsWeak(''), true);
  assert.equal(jwtSecretIsWeak('password'), true);
  assert.equal(jwtSecretIsWeak('your-super-secret-value-that-is-long'), true);
  assert.equal(jwtSecretIsWeak('a'.repeat(32)), false);
});
