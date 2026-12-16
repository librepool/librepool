import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../lib/password.js';

describe('verifyPassword (#424)', () => {
  it('accepts a password against a well-formed hash', () => {
    const stored = hashPassword('correct horse');
    expect(verifyPassword('correct horse', stored)).toBe(true);
    expect(verifyPassword('wrong horse', stored)).toBe(false);
  });

  it('rejects a truncated or empty hash instead of failing open', () => {
    const stored = hashPassword('correct horse');
    const [prefix, salt] = stored.split('$');
    // An empty hash part made scryptSync produce a zero-length buffer and
    // timingSafeEqual(empty, empty) returned true, accepting every password.
    expect(verifyPassword('anything', `${prefix}$${salt}$`)).toBe(false);
    // A 1-byte hash is a prefix-only check with 1/256 odds per guess.
    expect(verifyPassword('anything', `${prefix}$${salt}$00`)).toBe(false);
    expect(verifyPassword('anything', `${prefix}$00`)).toBe(false);
  });

  it('rejects a stored salt of the wrong length or non-hex data', () => {
    const stored = hashPassword('correct horse');
    const [, , hash] = stored.split('$');
    expect(verifyPassword('correct horse', `scrypt$ab$${hash}`)).toBe(false);
    expect(verifyPassword('correct horse', `scrypt$zz$${hash}`)).toBe(false);
  });
});
