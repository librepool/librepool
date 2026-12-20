import type { Db } from '../db/types.js';
import { decryptProxyUrl, encryptProxyUrl, isValidKeyProxyUrl, maskProxyUrl } from '../lib/key-proxy.js';
import type { ModelEgress } from '../lib/proxy.js';

/**
 * Per-model network route (#1947): storage and lookup.
 *
 * A model with no row inherits (key proxy, platform switch, global proxy).
 * `direct` always goes direct; `proxy` always goes through `proxyUrl`, or the
 * global proxy address when that is ''. The router reads this for every route
 * it builds, so lookups are served from an in-memory map per database,
 * rebuilt after any write.
 */

interface EgressRow {
  model_db_id: number;
  mode: 'direct' | 'proxy';
  proxy_encrypted: string | null;
  proxy_iv: string | null;
  proxy_auth_tag: string | null;
}

const cache = new WeakMap<Db, Map<number, ModelEgress>>();

function load(db: Db): Map<number, ModelEgress> {
  let map = cache.get(db);
  if (map) return map;
  map = new Map();
  let rows: EgressRow[] = [];
  try {
    rows = db.prepare('SELECT model_db_id, mode, proxy_encrypted, proxy_iv, proxy_auth_tag FROM model_egress').all() as EgressRow[];
  } catch {
    // Table not there yet (a DB that has not run this migration): inherit.
    rows = [];
  }
  for (const row of rows) {
    map.set(row.model_db_id, { mode: row.mode, proxyUrl: row.mode === 'proxy' ? decryptProxyUrl(row) : '' });
  }
  cache.set(db, map);
  return map;
}

export function invalidateModelEgressCache(db: Db): void {
  cache.delete(db);
}

/** The model's own route, or undefined when it inherits. */
export function getModelEgress(db: Db, modelDbId: number): ModelEgress | undefined {
  return load(db).get(modelDbId);
}

/** What the dashboard sees: the URL with any password masked. */
export function presentModelEgress(egress: ModelEgress | undefined): { mode: 'direct' | 'proxy'; proxyUrl: string | null } | null {
  if (!egress) return null;
  return { mode: egress.mode, proxyUrl: egress.mode === 'proxy' && egress.proxyUrl ? maskProxyUrl(egress.proxyUrl) : null };
}

export const MODEL_EGRESS_URL_ERROR =
  'egress.proxyUrl must be a proxy URL using http, https, socks4, socks4a, socks5 or socks5h, or empty for the global proxy';

export interface ModelEgressInput {
  mode: 'direct' | 'proxy';
  proxyUrl?: string | null;
}

interface ProxyCredentials {
  username: string;
  password: string;
}

function proxyCredentials(url: string): ProxyCredentials | null {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return null;
  const rest = url.slice(schemeEnd + 3);
  const pathStart = rest.search(/[/?#]/);
  const authority = pathStart < 0 ? rest : rest.slice(0, pathStart);
  const at = authority.lastIndexOf('@');
  if (at < 0) return null;
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(':');
  if (colon < 0) return null;
  return { username: userinfo.slice(0, colon), password: userinfo.slice(colon + 1) };
}

function withPassword(url: string, password: string): string {
  const schemeEnd = url.indexOf('://');
  const prefix = url.slice(0, schemeEnd + 3);
  const rest = url.slice(schemeEnd + 3);
  const pathStart = rest.search(/[/?#]/);
  const authority = pathStart < 0 ? rest : rest.slice(0, pathStart);
  const tail = pathStart < 0 ? '' : rest.slice(pathStart);
  const at = authority.lastIndexOf('@');
  const userinfo = authority.slice(0, at);
  const host = authority.slice(at + 1);
  const colon = userinfo.indexOf(':');
  return `${prefix}${userinfo.slice(0, colon)}:${password}@${host}${tail}`;
}

/**
 * Turn dashboard input into the route to store or test. A proxy URL equal to
 * the masked form of the stored one means "unchanged": the dashboard never
 * receives the password, so it sends the mask back. If the operator edits the
 * host/user of a masked URL, keeping the same username, the stored password is
 * carried over instead of storing the literal `***`. A mask marker with no
 * matching stored credential is refused rather than stored as a password.
 */
export function resolveModelEgressInput(db: Db, modelDbId: number, input: ModelEgressInput | null): ModelEgress | null | { error: string } {
  if (input === null) return null;
  if (input.mode === 'direct') return { mode: 'direct', proxyUrl: '' };
  let url = (input.proxyUrl ?? '').trim();
  const stored = getModelEgress(db, modelDbId);
  const storedUrl = stored?.mode === 'proxy' && stored.proxyUrl ? stored.proxyUrl : '';
  if (url && storedUrl && url === maskProxyUrl(storedUrl)) {
    url = storedUrl;
  } else if (url && url.includes('***')) {
    const submitted = proxyCredentials(url);
    if (submitted?.password === '***') {
      const actual = storedUrl ? proxyCredentials(storedUrl) : null;
      if (!actual || actual.password === '***' || submitted.username !== actual.username) {
        return { error: MODEL_EGRESS_URL_ERROR };
      }
      url = withPassword(url, actual.password);
    }
  }
  if (!isValidKeyProxyUrl(url)) return { error: MODEL_EGRESS_URL_ERROR };
  return { mode: 'proxy', proxyUrl: url };
}

/** Store a model's route; null clears it (inherit). */
export function setModelEgress(db: Db, modelDbId: number, egress: ModelEgress | null): void {
  if (egress === null) {
    db.prepare('DELETE FROM model_egress WHERE model_db_id = ?').run(modelDbId);
  } else {
    const enc = egress.mode === 'proxy' ? encryptProxyUrl(egress.proxyUrl) : { encrypted: null, iv: null, authTag: null };
    db.prepare(`
      INSERT INTO model_egress (model_db_id, mode, proxy_encrypted, proxy_iv, proxy_auth_tag, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(model_db_id) DO UPDATE SET
        mode = excluded.mode,
        proxy_encrypted = excluded.proxy_encrypted,
        proxy_iv = excluded.proxy_iv,
        proxy_auth_tag = excluded.proxy_auth_tag,
        updated_at = excluded.updated_at
    `).run(modelDbId, egress.mode, enc.encrypted, enc.iv, enc.authTag);
  }
  invalidateModelEgressCache(db);
}
