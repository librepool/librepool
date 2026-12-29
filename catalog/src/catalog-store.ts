/**
 * Catalog store — the feed service's source of truth.
 *
 * The feed's catalog lives in ITS OWN seed data (CATALOG_SEED_PATH, default
 * data/seed-catalog.json), populated by scrapers + curation in later phases.
 * It is NOT a single router's SQLite file: export-catalog.ts can produce a
 * compatible document from a router DB, but the feed service never reads a
 * router DB at runtime.
 *
 * Snapshot cadence: the monthly (15-day-lagged) document is regenerated
 * whenever the live catalog version changes AND at least once every 24h
 * (models age into the free tier daily, not just on version bumps). The
 * monthly minimum is a floor; regenerating on version change is the rule.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Catalog, SeedCatalog } from './types.ts';
import { applyBenchmarkRanks } from './ranking.ts';
import { signBytes } from './signing.ts';
import { buildLiveDocument, buildMonthlySnapshot } from './snapshot.ts';

export const MIN_CATALOG_VERSION = '2026.06.07';
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A real premiumSince is at most "today" (scrapers stamp today) and the
 *  free-tier lag is 15 days; a stamp more than a year ahead is a typo that
 *  would hide the entry from the free tier for years. */
const MAX_PREMIUM_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
/** Seed stamps are ISO 8601 dates: date-only, or a date-time with an
 *  explicit zone (todayStamp() emits YYYY-MM-DDTHH:mm:ss.sssZ). Date.parse
 *  alone accepts typos like `2026/01/05` or a dropped trailing `Z`, silently
 *  misreading the stamp instead of rejecting the seed. */
const PREMIUM_SINCE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const PREMIUM_SINCE_SECTIONS = [
  'models',
  'embeddings',
  'transcriptionModels',
  'videoModels',
  'searchEngines',
  'decisionModels',
  'specialistTextModels',
] as const;

function validatePremiumSince(
  seedPath: string,
  seed: SeedCatalog,
  nowMs: number,
): void {
  for (const section of PREMIUM_SINCE_SECTIONS) {
    const entries: unknown = seed[section];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !('premiumSince' in entry))
        continue;
      const record = entry as Record<string, unknown>;
      const stamp = record.premiumSince;
      if (stamp === undefined || stamp === null) continue;
      const id = record.modelId ?? record.engineId;
      const label = `${typeof record.platform === 'string' ? record.platform : '?'}:${typeof id === 'string' ? id : '?'}`;
      const since =
        typeof stamp === 'string' && PREMIUM_SINCE_PATTERN.test(stamp)
          ? Date.parse(stamp)
          : NaN;
      if (Number.isNaN(since)) {
        throw new Error(
          `seed catalog at ${seedPath} has an unreadable premiumSince ${JSON.stringify(stamp)} on ${label} — expected an ISO 8601 date`,
        );
      }
      if (since > nowMs + MAX_PREMIUM_AHEAD_MS) {
        throw new Error(
          `seed catalog at ${seedPath} has a future premiumSince ${stamp} on ${label} — more than 1 year ahead`,
        );
      }
    }
  }
}

export function loadSeed(seedPath: string): SeedCatalog {
  const raw = fs.readFileSync(seedPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object')
    throw new Error(`seed catalog at ${seedPath} is not an object`);
  const seed = parsed as SeedCatalog;
  if (typeof seed.version !== 'string')
    throw new Error(`seed catalog at ${seedPath} has no version`);
  if (seed.version < MIN_CATALOG_VERSION) {
    throw new Error(
      `seed catalog version ${seed.version} is below MIN_CATALOG_VERSION ${MIN_CATALOG_VERSION} — the router would ignore it`,
    );
  }
  if (!Array.isArray(seed.models) || !Array.isArray(seed.quirks)) {
    throw new Error(`seed catalog at ${seedPath} needs models[] and quirks[]`);
  }
  validatePremiumSince(seedPath, seed, Date.now());
  return seed;
}

interface CachedCatalogEntry {
  doc: Catalog;
  bytes?: Buffer;
  signature?: { key: crypto.KeyObject; value: string };
}

export interface SignedCatalogPayload {
  doc: Catalog;
  bytes: Buffer;
  signature: string;
}

export class CatalogStore {
  private seed: SeedCatalog;
  private liveCache: (CachedCatalogEntry & { version: string }) | null = null;
  private monthlyCache:
    (CachedCatalogEntry & { builtAtMs: number; version: string }) | null = null;
  private readonly seedPath: string | null;
  private seedFingerprint: string | null = null;

  constructor(seed: SeedCatalog, seedPath?: string) {
    this.seed = seed;
    this.seedPath = seedPath ?? null;
    if (this.seedPath)
      this.seedFingerprint = CatalogStore.fingerprint(this.seedPath);
  }

  /** mtime+size+ino: a `cp -p` restore from .bak (old mtime preserved, new
   *  inode/content) must also trigger a reload, not just fresh writes. */
  private static fingerprint(path: string): string | null {
    try {
      const st = fs.statSync(path);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return null;
    }
  }

  /**
   * Reload the seed when its file changed on disk (the daily rankings job
   * and scrapers rewrite it in a separate process). Checked on every serve
   * via internalLive(); a stat per request is cheaper than a restart, and
   * an unreadable/invalid rewrite keeps serving the last good seed.
   */
  private brokenFingerprint: string | null = null;
  private nextRetryMs = 0;

  private maybeReloadSeed(): void {
    if (!this.seedPath) return;
    const fp = CatalogStore.fingerprint(this.seedPath);
    if (fp === null || fp === this.seedFingerprint) return;
    // A failed load (torn write mid-flight) must not suppress the file
    // forever: retry after a short throttle, and only record the
    // fingerprint once a post-read re-stat confirms it didn't change.
    if (this.brokenFingerprint === fp && Date.now() < this.nextRetryMs) return;
    try {
      const fresh = loadSeed(this.seedPath);
      this.replaceSeed(fresh);
      this.brokenFingerprint = null;
      this.seedFingerprint =
        CatalogStore.fingerprint(this.seedPath) === fp ? fp : null;
    } catch (err) {
      // A broken rewrite is retried every 5s until the file changes; warn
      // once per fingerprint so a persistent failure is observable without
      // spamming the log on every throttled retry of the same file (#1195).
      if (this.brokenFingerprint !== fp) {
        console.warn(
          `[catalog] seed reload failed for ${this.seedPath} (${err instanceof Error ? err.message : String(err)}); serving last good seed`,
        );
      }
      this.brokenFingerprint = fp;
      this.nextRetryMs = Date.now() + 5_000;
    }
  }

  get version(): string {
    this.maybeReloadSeed();
    return this.seed.version;
  }

  /** Replace the live catalog (e.g. after a scraper run) and drop the
   *  cached live document and monthly snapshot so both rebuild on next use. */
  replaceSeed(seed: SeedCatalog): void {
    this.seed = seed;
    this.liveCache = null;
    this.monthlyCache = null;
  }

  /** The live catalog with benchmark ranks folded in but feed-internal
   *  fields (chat-model premiumSince, benchmarks) still present. This is
   *  what the monthly snapshot is filtered from — the served live document
   *  strips those fields, so filtering must happen BEFORE stripping. */
  private buildInternalLive(nowMs: number): Catalog {
    const ranked = applyBenchmarkRanks(this.seed.models);
    return {
      ...(this.seed as Catalog),
      generatedAt: new Date(nowMs).toISOString(),
      tier: 'live',
      models: ranked,
    };
  }

  private internalLive(nowMs: number = Date.now()): Catalog {
    this.maybeReloadSeed();
    return this.buildInternalLive(nowMs);
  }

  /** The live document: benchmark ranks folded into intelligenceRank,
   *  feed-internal fields stripped, signed at serve time. Cached until the
   *  seed changes (version bump or file reload); generatedAt freezes with
   *  the cached document, which is safe because routers key on version. */
  liveDocument(nowMs: number = Date.now()): Catalog {
    this.maybeReloadSeed();
    const version = this.seed.version;
    if (!this.liveCache || this.liveCache.version !== version) {
      const internal = this.buildInternalLive(nowMs);
      this.liveCache = {
        version,
        doc: buildLiveDocument(internal, internal.models, nowMs),
      };
    }
    return this.liveCache.doc;
  }

  /** The monthly document: the catalog as of 15 days ago. Regenerated when
   *  the live version changed or the cached snapshot is older than 24h. */
  monthlyDocument(nowMs: number = Date.now()): Catalog {
    this.maybeReloadSeed();
    if (
      this.monthlyCache &&
      this.monthlyCache.version === this.seed.version &&
      nowMs - this.monthlyCache.builtAtMs < SNAPSHOT_MAX_AGE_MS
    ) {
      return this.monthlyCache.doc;
    }
    const live = this.buildInternalLive(nowMs);
    const doc = buildMonthlySnapshot(live, nowMs);
    this.monthlyCache = { builtAtMs: nowMs, version: live.version, doc };
    return doc;
  }

  /** Serialize once per cached document and reuse the bytes and signature. */
  private signedPayload(
    entry: CachedCatalogEntry,
    privateKey: crypto.KeyObject,
  ): SignedCatalogPayload {
    if (!entry.bytes) entry.bytes = Buffer.from(JSON.stringify(entry.doc));
    if (!entry.signature || entry.signature.key !== privateKey) {
      entry.signature = {
        key: privateKey,
        value: signBytes(privateKey, entry.bytes),
      };
    }
    return {
      doc: entry.doc,
      bytes: entry.bytes,
      signature: entry.signature.value,
    };
  }

  /** Cached live payload: serialized bytes and Ed25519 signature (#693). */
  signedLivePayload(
    privateKey: crypto.KeyObject,
    nowMs: number = Date.now(),
  ): SignedCatalogPayload {
    this.liveDocument(nowMs);
    const entry = this.liveCache;
    if (!entry || entry.version !== this.seed.version) {
      throw new Error(
        'liveDocument must populate the current live cache entry',
      );
    }
    return this.signedPayload(entry, privateKey);
  }

  /** Cached monthly payload: serialized bytes and Ed25519 signature (#693). */
  signedMonthlyPayload(
    privateKey: crypto.KeyObject,
    nowMs: number = Date.now(),
  ): SignedCatalogPayload {
    this.monthlyDocument(nowMs);
    const entry = this.monthlyCache;
    if (!entry || entry.version !== this.seed.version) {
      throw new Error(
        'monthlyDocument must populate the current monthly cache entry',
      );
    }
    return this.signedPayload(entry, privateKey);
  }
}
