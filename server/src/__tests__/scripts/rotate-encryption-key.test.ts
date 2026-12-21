import { describe, it, expect, beforeAll } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt, decrypt } from '../../lib/crypto.js';
import {
  rotateSecrets,
  applyRotation,
  encryptWith,
  decryptWith,
} from '../../scripts/rotate-encryption-key.js';

const OLD_KEY = Buffer.from('a'.repeat(64), 'hex'); // 64 hex chars
const NEW_KEY = Buffer.from('b'.repeat(64), 'hex');

// Seed one row in every encryption group with the OLD key.
function seedRows() {
  const db = getDb();
  const keyEnc = encryptWith(OLD_KEY, 'sk-prod-secret-123');
  db.prepare('INSERT INTO api_keys (platform, encrypted_key, iv, auth_tag, status, enabled) VALUES (?,?,?,?,?,?)')
    .run('openai', keyEnc.encrypted, keyEnc.iv, keyEnc.authTag, 'unknown', 1);
  const proxyEnc = encryptWith(OLD_KEY, 'http://user:pass@proxy.local:8080');
  db.prepare("UPDATE api_keys SET proxy_encrypted = ?, proxy_iv = ?, proxy_auth_tag = ? WHERE platform = 'openai'")
    .run(proxyEnc.encrypted, proxyEnc.iv, proxyEnc.authTag);
  const profileEnc = encryptWith(OLD_KEY, 'cp-secret');
  db.prepare('INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled) VALUES (?,?,?,?,?,?)')
    .run('claude', 'hash1', profileEnc.encrypted, profileEnc.iv, profileEnc.authTag, 1);
  const model = db.prepare('SELECT id FROM models ORDER BY id LIMIT 1').get() as { id: number };
  const egressEnc = encryptWith(OLD_KEY, 'socks5://u:p@egress.internal:1080');
  db.prepare("INSERT INTO model_egress (model_db_id, mode, proxy_encrypted, proxy_iv, proxy_auth_tag) VALUES (?, 'proxy', ?, ?, ?)")
    .run(model.id, egressEnc.encrypted, egressEnc.iv, egressEnc.authTag);
}

describe('rotate-encryption-key: key rotation round-trip', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedRows();
  });

  it('re-encrypts every stored secret so the new key can decrypt it', () => {
    const result = rotateSecrets(getDb(), OLD_KEY, NEW_KEY);
    expect(result.error).toBeUndefined();
    expect(result.rows).toHaveLength(4);

    applyRotation(getDb(), result.rows);

    const rows = getDb().prepare('SELECT id, encrypted_key, iv, auth_tag FROM api_keys').all() as Array<{ id: number; encrypted_key: string; iv: string; auth_tag: string }>;
    expect(decryptWith(NEW_KEY, rows[0].encrypted_key, rows[0].iv, rows[0].auth_tag)).toBe('sk-prod-secret-123');

    const proxy = getDb().prepare('SELECT proxy_encrypted, proxy_iv, proxy_auth_tag FROM api_keys').get() as { proxy_encrypted: string; proxy_iv: string; proxy_auth_tag: string };
    expect(decryptWith(NEW_KEY, proxy.proxy_encrypted, proxy.proxy_iv, proxy.proxy_auth_tag)).toBe('http://user:pass@proxy.local:8080');

    const cp = getDb().prepare('SELECT encrypted_key, iv, auth_tag FROM client_profiles').get() as { encrypted_key: string; iv: string; auth_tag: string };
    expect(decryptWith(NEW_KEY, cp.encrypted_key, cp.iv, cp.auth_tag)).toBe('cp-secret');

    const egress = getDb().prepare('SELECT proxy_encrypted, proxy_iv, proxy_auth_tag FROM model_egress').get() as { proxy_encrypted: string; proxy_iv: string; proxy_auth_tag: string };
    expect(decryptWith(NEW_KEY, egress.proxy_encrypted, egress.proxy_iv, egress.proxy_auth_tag)).toBe('socks5://u:p@egress.internal:1080');
  });
});

describe('rotate-encryption-key: wrong-key protection', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedRows();
  });

  it('reports an error (and no rows) when the old key cannot decrypt a value', () => {
    const wrong = Buffer.from('c'.repeat(64), 'hex');
    const result = rotateSecrets(getDb(), wrong, NEW_KEY);
    expect(result.rows).toHaveLength(0);
    expect(result.error).toMatch(/cannot decrypt/);
  });
});

describe('rotate-encryption-key: aes-256-gcm parity with crypto.ts', () => {
  it('produces ciphertext the server crypto module can open (same params)', () => {
    // The rotate script must be a drop-in re-encryptor for the running server:
    // a value encrypted with encryptWith() has to decrypt under the server's
    // crypto.decrypt() with the same key, and vice versa.
    process.env.ENCRYPTION_KEY = 'd'.repeat(64);
    const key = Buffer.from('d'.repeat(64), 'hex');
    initDb(':memory:');

    const serverEnc = encrypt('roundtrip-parity');
    // The rotate script decrypts it with the same raw key bytes.
    expect(decryptWith(key, serverEnc.encrypted, serverEnc.iv, serverEnc.authTag)).toBe('roundtrip-parity');
    // And its own ciphertext decrypts under the server module with that key.
    const scriptEnc = encryptWith(key, 'script-parity');
    expect(decrypt(scriptEnc.encrypted, scriptEnc.iv, scriptEnc.authTag)).toBe('script-parity');
  });
});
describe('rotate-encryption-key: corrupt model egress aborts whole rotation', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedRows();
    // Corrupt the egress ciphertext (encrypted under a different key).
    const wrong = encryptWith(Buffer.from('c'.repeat(64), 'hex'), 'corrupt');
    getDb().prepare('UPDATE model_egress SET proxy_encrypted = ?, proxy_iv = ?, proxy_auth_tag = ?')
      .run(wrong.encrypted, wrong.iv, wrong.authTag);
  });

  it('reports the egress row and leaves every secret unrotated', () => {
    const before = getDb().prepare('SELECT encrypted_key, iv, auth_tag FROM api_keys').get();
    const result = rotateSecrets(getDb(), OLD_KEY, NEW_KEY);
    expect(result.rows).toHaveLength(0);
    expect(result.error).toMatch(/model egress proxy override/);
    expect(result.error).toMatch(/cannot decrypt/);
    expect(getDb().prepare('SELECT encrypted_key, iv, auth_tag FROM api_keys').get()).toEqual(before);
  });
});
