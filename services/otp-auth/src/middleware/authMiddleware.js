import crypto from 'crypto';
import jwt from 'jsonwebtoken';

const RESET_PURPOSE = 'password_reset';

function secret() {
  const value = process.env.JWT_SECRET;
  if (!value) throw new Error('JWT_SECRET is not configured');
  return value;
}

// Binds a reset token to the current password hash, so it stops working once the password changes.
function passwordFingerprint(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash || '')).digest('hex').slice(0, 32);
}

export function authRequired(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const payload = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    if (payload.purpose) return res.status(401).json({ error: 'Unauthorized' });
    req.user = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized' });
  }
}

export function generateJwt(user) {
  const payload = { id: user._id, mobile: user.mobile };
  return jwt.sign(payload, secret(), { expiresIn: '7d' });
}

export function generateResetToken(user) {
  const payload = { mobile: user.mobile, purpose: RESET_PURPOSE, pwf: passwordFingerprint(user.passwordHash) };
  return jwt.sign(payload, secret(), { expiresIn: '15m' });
}

/** Returns true only for an unexpired reset token issued for this user and their current password. */
export function isValidResetToken(token, user) {
  try {
    const payload = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    return payload.purpose === RESET_PURPOSE
      && payload.mobile === user.mobile
      && payload.pwf === passwordFingerprint(user.passwordHash);
  } catch {
    return false;
  }
}
