import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'crypto';

/**
 * License admin password hashing: PBKDF2-SHA256, stored as
 *   pbkdf2$sha256$<iterations>$<salt base64>$<hash base64>
 * PBKDF2 (not scrypt / bcrypt) because the Omnipos desktop app checks the same hash in the
 * browser with WebCrypto, which supports PBKDF2 natively.
 */
const ITERATIONS = 120_000;
const KEY_BYTES = 32;

export const DEFAULT_ADMIN_PASSWORD = '1234';

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(String(password), salt, ITERATIONS, KEY_BYTES, 'sha256');
  return `pbkdf2$sha256$${ITERATIONS}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function isPasswordHash(v: unknown): v is string {
  return typeof v === 'string' && /^pbkdf2\$sha256\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(v);
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!isPasswordHash(stored)) return false;
  const [, , iter, saltB64, hashB64] = stored.split('$');
  const expected = Buffer.from(hashB64, 'base64');
  const actual = pbkdf2Sync(String(password), Buffer.from(saltB64, 'base64'), Number(iter), expected.length, 'sha256');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
