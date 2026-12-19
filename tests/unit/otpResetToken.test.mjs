import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let mw;
before(async () => {
  process.env.JWT_SECRET = 'unit-test-secret-0123456789';
  mw = await import('../../services/otp-auth/src/middleware/authMiddleware.js');
});

const user = { _id: 'u1', mobile: '+15550000001', passwordHash: '$2a$10$original' };

function runAuth(token) {
  const req = { headers: { authorization: `Bearer ${token}` } };
  let status = 200;
  let passed = false;
  const res = { status(code) { status = code; return { json() {} }; } };
  mw.authRequired(req, res, () => { passed = true; });
  return { status, passed };
}

test('reset token is accepted only for the same user and current password', () => {
  const token = mw.generateResetToken(user);
  assert.equal(mw.isValidResetToken(token, user), true);
  assert.equal(mw.isValidResetToken(token, { ...user, mobile: '+15550000002' }), false);
  assert.equal(mw.isValidResetToken(token, { ...user, passwordHash: '$2a$10$changed' }), false);
});

test('a login token or garbage is never a reset token', () => {
  assert.equal(mw.isValidResetToken(mw.generateJwt(user), user), false);
  assert.equal(mw.isValidResetToken('not-a-jwt', user), false);
  assert.equal(mw.isValidResetToken('', user), false);
});

test('a reset token cannot authenticate API requests', () => {
  assert.deepEqual(runAuth(mw.generateResetToken(user)), { status: 401, passed: false });
  assert.equal(runAuth(mw.generateJwt(user)).passed, true);
});
