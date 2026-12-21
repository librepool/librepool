/**
 * Entrypoint for the LibrePool catalog feed service.
 *
 * Loads .env (if present, no dependency — tiny inline parser), the seed
 * catalog, the license store, and the Ed25519 signing key, then serves.
 * See catalog/README.md for how to run it and point a dev router at it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { CatalogStore, loadSeed } from './catalog-store.ts';
import { LicenseStore } from './license-store.ts';
import { startFeedService } from './server.ts';
import { loadPrivateKey, publicKeyPem } from './signing.ts';
import {
  loadStripeConfig,
  stripeCheckoutConfigured,
  stripeIsConfigured,
  stripePortalConfigured,
  stripeWebhookConfigured,
} from './stripe.ts';
import { parseListenPort } from './port.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_ROOT = path.resolve(__dirname, '..');

export function loadDotEnv(
  envPath: string = path.join(CATALOG_ROOT, '.env'),
  env: Record<string, string | undefined> = process.env,
): void {
  if (!fs.existsSync(envPath)) return;
  for (const [name, value] of Object.entries(
    parseEnv(fs.readFileSync(envPath, 'utf8')),
  )) {
    if (!(name in env)) env[name] = value;
  }
}

function resolvePath(value: string | undefined, fallback: string): string {
  const raw = value ?? fallback;
  return path.isAbsolute(raw) ? raw : path.join(CATALOG_ROOT, raw);
}

function main(): void {
  loadDotEnv();
  let port: number;
  try {
    port = parseListenPort(process.env.CATALOG_PORT, 8080, 'CATALOG_PORT');
  } catch (err) {
    console.error(`[catalog] ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  const seedPath = resolvePath(
    process.env.CATALOG_SEED_PATH,
    './data/seed-catalog.json',
  );
  const licensePath = resolvePath(
    process.env.CATALOG_LICENSE_DB_PATH,
    './data/licenses.db',
  );
  const catalogStore = new CatalogStore(loadSeed(seedPath), seedPath);
  const licenseStore = new LicenseStore(licensePath);
  const privateKey = loadPrivateKey();
  const stripeConfig = loadStripeConfig();
  const host = process.env.CATALOG_HOST ?? '127.0.0.1';
  console.log(
    `[catalog] signing public key:\n${publicKeyPem(privateKey).trim()}`,
  );
  console.log(
    `[catalog] seed: ${seedPath} (v${catalogStore.version}), licenses: ${licenseStore.size} key(s) in store`,
  );
  console.log(
    `[catalog] stripe: ${stripeIsConfigured(stripeConfig) ? 'configured' : `checkout=${stripeCheckoutConfigured(stripeConfig) ? 'yes' : 'no'}/portal=${stripePortalConfigured(stripeConfig) ? 'yes' : 'no'}/webhook=${stripeWebhookConfigured(stripeConfig) ? 'yes' : 'no'} (NOT fully configured)`}`,
  );
  startFeedService(
    { catalogStore, licenseStore, privateKey, stripeConfig },
    port,
    host,
  );
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url))
  main();
