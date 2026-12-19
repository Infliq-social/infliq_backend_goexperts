import bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
import { Otp } from '../models/Otp.js';
import { User } from '../models/User.js';
import { generateJwt, generateResetToken, isValidResetToken } from '../middleware/authMiddleware.js';
import twilioPkg from 'twilio';

const otpsPerHour = new Map(); // key: mobile, value: { count, windowStart }

function canSendOtp(mobile) {
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const existing = otpsPerHour.get(mobile);
  if (!existing || now - existing.windowStart > windowMs) {
    otpsPerHour.set(mobile, { count: 0, windowStart: now });
    return true;
  }
  return existing.count < 3;
}

function recordOtpSend(mobile) {
  const existing = otpsPerHour.get(mobile);
  if (existing) {
    existing.count += 1;
  } else {
    otpsPerHour.set(mobile, { count: 1, windowStart: Date.now() });
  }
}

export async function sendOtp(req, res) {
  try {
    const { mobile, type = 'login' } = req.body || {};
    if (!mobile) return res.status(400).json({ error: 'Mobile is required' });
    if (!canSendOtp(mobile)) return res.status(429).json({ error: 'Too many OTP requests. Try later.' });
    const otp = randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await Otp.deleteMany({ mobile, type });
    await Otp.create({ mobile, otpHash, type, expiresAt });
    recordOtpSend(mobile);
    const client = twilioPkg(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    await client.messages.create({
      from: process.env.TWILIO_PHONE_NUMBER,
      to: mobile,
      body: `Your Infliq OTP is ${otp}. It expires in 5 minutes.`
    });
    return res.json({ success: true });
  } catch (e) {
    console.error('sendOtp', e);
    return res.status(500).json({ error: 'Failed to send OTP' });
  }
}

export async function verifyOtp(req, res) {
  try {
    const { mobile, otp } = req.body || {};
    if (!mobile || !otp) return res.status(400).json({ error: 'Mobile and OTP required' });
    const record = await Otp.findOne({ mobile, type: { $in: ['login', 'signup'] } }).sort({ createdAt: -1 });
    if (!record) return res.status(400).json({ error: 'No OTP found' });
    if (record.attempts >= 5) return res.status(429).json({ error: 'Too many wrong attempts' });
    if (record.expiresAt < new Date()) return res.status(400).json({ error: 'OTP expired' });
    const ok = await bcrypt.compare(otp, record.otpHash);
    if (!ok) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ error: 'Incorrect OTP' });
    }
    await Otp.deleteMany({ mobile, type: { $in: ['login', 'signup'] } });
    let user = await User.findOne({ mobile });
    if (!user) {
      user = await User.create({ mobile, isVerified: true });
    }
    const token = generateJwt(user);
    return res.json({ success: true, token, user: { id: user._id, mobile: user.mobile } });
  } catch (e) {
    console.error('verifyOtp', e);
    return res.status(500).json({ error: 'Failed to verify OTP' });
  }
}

export async function forgotPassword(req, res) {
  try {
    const { mobile } = req.body || {};
    if (!mobile) return res.status(400).json({ error: 'Mobile is required' });
    const user = await User.findOne({ mobile });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!canSendOtp(mobile)) return res.status(429).json({ error: 'Too many OTP requests. Try later.' });
    const otp = randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await Otp.deleteMany({ mobile, type: 'reset' });
    await Otp.create({ mobile, otpHash, type: 'reset', expiresAt });
    recordOtpSend(mobile);
    const client = twilioPkg(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    await client.messages.create({
      from: process.env.TWILIO_PHONE_NUMBER,
      to: mobile,
      body: `Your Infliq password reset OTP is ${otp}. It expires in 5 minutes.`
    });
    return res.json({ success: true });
  } catch (e) {
    console.error('forgotPassword', e);
    return res.status(500).json({ error: 'Failed to send reset OTP' });
  }
}

export async function verifyResetOtp(req, res) {
  try {
    const { mobile, otp } = req.body || {};
    if (!mobile || !otp) return res.status(400).json({ error: 'Mobile and OTP required' });
    const record = await Otp.findOne({ mobile, type: 'reset' }).sort({ createdAt: -1 });
    if (!record) return res.status(400).json({ error: 'No OTP found' });
    if (record.attempts >= 5) return res.status(429).json({ error: 'Too many wrong attempts' });
    if (record.expiresAt < new Date()) return res.status(400).json({ error: 'OTP expired' });
    const ok = await bcrypt.compare(otp, record.otpHash);
    if (!ok) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ error: 'Incorrect OTP' });
    }
    const user = await User.findOne({ mobile });
    if (!user) return res.status(404).json({ error: 'User not found' });
    await Otp.deleteMany({ mobile, type: 'reset' });
    // Short-lived (15 min), single-purpose token; it cannot be used as a login token.
    const tempToken = generateResetToken(user);
    return res.json({ success: true, tempToken });
  } catch (e) {
    console.error('verifyResetOtp', e);
    return res.status(500).json({ error: 'Failed to verify reset OTP' });
  }
}

export async function resetPassword(req, res) {
  try {
    const { mobile, password, tempToken } = req.body || {};
    const header = req.headers.authorization || '';
    const resetToken = header.startsWith('Bearer ') ? header.slice(7) : tempToken;
    if (!mobile || !password) return res.status(400).json({ error: 'Mobile and password required' });
    if (!resetToken) return res.status(401).json({ error: 'Reset token required' });
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const user = await User.findOne({ mobile });
    if (!user || !isValidResetToken(resetToken, user)) {
      return res.status(401).json({ error: 'Invalid or expired reset token' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    user.passwordHash = passwordHash;
    await user.save();
    return res.json({ success: true });
  } catch (e) {
    console.error('resetPassword', e);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
}


