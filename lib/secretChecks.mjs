const WEAK_EXACT = new Set(['password', 'secret', 'changeme', 'jwt-secret', 'infliq']);

export function jwtSecretIsWeak(secret) {
  if (!secret || secret.length < 32) return true;
  if (WEAK_EXACT.has(secret.toLowerCase())) return true;
  if (/^your[-_ ]/i.test(secret)) return true;
  return false;
}

export function assertJwtSecret(secret) {
  if (!secret) {
    console.error('JWT_SECRET must be set. Refusing to sign or verify tokens with a default.');
    process.exit(1);
  }
  const production = process.env.NODE_ENV === 'production';
  if (jwtSecretIsWeak(secret)) {
    const message = 'JWT_SECRET is a placeholder or shorter than 32 characters.';
    if (production) {
      console.error(message + ' Refusing to start in production.');
      process.exit(1);
    }
    console.warn(message + ' Replace it before any shared or production deployment.');
  }
}

export function databasePassword() {
  const password = process.env.DB_PASSWORD || '';
  if (!password && process.env.NODE_ENV === 'production') {
    console.error('DB_PASSWORD must be set in production. Refusing the built-in password fallback.');
    process.exit(1);
  }
  return password;
}
