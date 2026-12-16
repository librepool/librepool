import crypto from 'crypto';

// Password hashing with Node's built-in scrypt (no external dependency).
// Stored format: `scrypt$<saltHex>$<hashHex>`.
const KEYLEN = 64;
const SALT_BYTES = 16;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(password, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  // A damaged row must deny, never fail open: an empty hash decoded to a
  // zero-length key and timingSafeEqual(empty, empty) accepted any password.
  if (parts[1].length !== SALT_BYTES * 2 || parts[2].length !== KEYLEN * 2) return false;
  if (!/^[0-9a-f]+$/i.test(parts[1]) || !/^[0-9a-f]+$/i.test(parts[2])) return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(password, salt, KEYLEN);
  } catch {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}
