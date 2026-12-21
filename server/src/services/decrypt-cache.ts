import { decrypt } from '../lib/crypto.js';

// Key decryption cache: AES-GCM decrypt of every candidate key used to run on
// each routing pass. Entries are keyed by key id + ciphertext — a rotated or
// updated key changes its encrypted_key, so a stale entry can never be served.
// Deletion and rotation hooks evict the entry so plaintext does not outlive the
// row (#111), and the cap bounds growth when churn bypasses those hooks (raw
// SQL in scripts/tests). One entry is ~64 bytes and key counts are
// human-scale; 1000 is far above any realistic install.
const MAX_DECRYPTED_KEYS = 1000;
const decryptCache = new Map<number, { ct: string; plain: string }>();

/** Drop a key's cached plaintext after deletion or credential rotation. */
export function forgetDecryptedKey(keyId: number): void {
  decryptCache.delete(keyId);
}

export function cachedDecrypt(keyId: number, ct: string, iv: string, authTag: string): string {
  const hit = decryptCache.get(keyId);
  if (hit && hit.ct === ct) return hit.plain;
  // A changed ciphertext can never use the old plaintext; drop it before
  // decrypting so even a failed decrypt does not leave it in memory.
  if (hit) decryptCache.delete(keyId);
  const plain = decrypt(ct, iv, authTag);
  if (decryptCache.size >= MAX_DECRYPTED_KEYS) {
    const oldest = decryptCache.keys().next().value;
    if (oldest !== undefined) decryptCache.delete(oldest);
  }
  decryptCache.set(keyId, { ct, plain });
  return plain;
}
