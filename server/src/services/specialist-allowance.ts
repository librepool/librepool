import { createHash } from 'node:crypto';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { decrypt } from '../lib/crypto.js';
import { cloudinaryCredentials, nyckelCredentials } from '../providers/cloudinary-nyckel.js';
import type { Db } from '../db/types.js';

function usageSettingName(provider: 'nyckel' | 'cloudinary', account: string): string {
  return provider + '_usage_' + createHash('sha256').update(account).digest('hex');
}

// Reserve before dispatch, including ambiguous timeouts. This caps local usage,
// not activity on another installation or on the provider's own dashboard.
export function reserveMonthlyCalls(provider: 'nyckel' | 'cloudinary', account: string, units: number) {
  const name = usageSettingName(provider, account);
  const month = new Date().toISOString().slice(0, 7);
  const limit = provider === 'nyckel' ? 100 : 50;
  return getDb().transaction(() => {
    const [period, count] = (getSetting(name) ?? '').split(':');
    const used = period === month ? Number(count) : 0;
    if (!Number.isSafeInteger(used) || used < 0 || used + units > limit) return false;
    setSetting(name, month + ':' + (used + units));
    return true;
  })();
}


/**
 * Remove usage rows whose provider account no longer has any key row (#193).
 * The ledger is keyed by a hash of the account, so deletion has to recompute
 * the live accounts from the remaining credentials and sweep the rest.
 */
export function pruneStaleMonthlyCallUsage(db: Db): number {
  const rows = db.prepare(
    "SELECT key FROM settings WHERE key LIKE 'nyckel_usage_%' OR key LIKE 'cloudinary_usage_%'",
  ).all() as { key: string }[];
  if (rows.length === 0) return 0;

  const keys = db.prepare(
    "SELECT platform, encrypted_key, iv, auth_tag FROM api_keys WHERE platform IN ('nyckel', 'cloudinary')",
  ).all() as { platform: string; encrypted_key: string; iv: string; auth_tag: string }[];
  const live = new Set<string>();
  for (const row of keys) {
    let secret: string;
    try {
      secret = decrypt(row.encrypted_key, row.iv, row.auth_tag);
    } catch {
      continue;
    }
    if (row.platform === 'nyckel') {
      const creds = nyckelCredentials(secret);
      if (creds) live.add(usageSettingName('nyckel', creds.client_id));
    } else if (row.platform === 'cloudinary') {
      const creds = cloudinaryCredentials(secret);
      if (creds) live.add(usageSettingName('cloudinary', creds.cloud));
    }
  }

  const del = db.prepare('DELETE FROM settings WHERE key = ?');
  let removed = 0;
  for (const row of rows) {
    if (live.has(row.key)) continue;
    removed += Number(del.run(row.key).changes ?? 0);
  }
  return removed;
}
