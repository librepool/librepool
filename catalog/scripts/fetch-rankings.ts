/**
 * Ranking fetch job — pull benchmark scores into the seed catalog.
 *
 * Usage (from catalog/):
 *   node scripts/fetch-rankings.ts [--dry-run] [--apply]
 *     [--seed <path>] [--map <path>] [--budget <path>]
 *     [--sources aa,benchlm,llmstats] [--offline]
 *
 * Default is --dry-run: fetch (or read the snapshot/cache), print what
 * would change, write NOTHING to the seed catalog. --apply merges the
 * fetched scores into the seed's per-model `benchmarks` fields + sourceDate
 * and writes the seed back, after writing a `<seed>.bak` backup first
 * (`*.bak` is git-ignored).
 *
 * --offline reads only the cached raw snapshots
 * (`data/catalog.ranking-cache-<source>.json`, written by a previous live
 * run) plus the LLM Stats file — no network, no budget consumed.
 *
 * IMPORTANT — quota: a dry run still FETCHES, so it still consumes provider
 * quota (AA 100 req/day, BenchLM 250 reads/month) and still updates the
 * budget file and the raw-snapshot cache. "Writes nothing" means the seed
 * catalog only. Run --offline --dry-run when you want a zero-quota preview.
 *
 * NEVER run --apply against the real catalog/data/seed-catalog.json during
 * development — test against temp copies only (--seed /tmp/seed-test.json).
 * Keys come from the environment (or catalog/.env, loaded the same way
 * src/index.ts loads it): LIBREPOOL_RANKING_AA_KEY (or
 * ARTIFICIAL_INTELLIGENCE_API_KEY), LIBREPOOL_RANKING_BENCHLM_KEY (or
 * BENCH_LM_API_KEY), LIBREPOOL_RANKING_LLMSTATS_KEY or
 * LLM_STATS_API_KEY (repo-root .env). A source whose key is missing is
 * skipped with a warning, not an error.
 *
 * Exit codes: 0 = all requested sources fetched (or were skipped for a
 * missing key/file) and the seed was (or would be) written; 1 = a requested
 * source failed (HTTP error, budget exhausted, malformed payload) or the
 * seed could not be read/written; 2 = usage error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSeed } from '../src/catalog-store.ts';
import {
  ENV_AA_KEY,
  applyEnvFiles,
  ENV_AA_KEY_ALIAS,
  ENV_LLMSTATS_KEY,
  ENV_LLM_STATS_API_KEY,
  ENV_BENCHLM_KEY,
  ENV_BENCHLM_KEY_ALIAS,
  RankingFetchError,
  budgetStatus,
  defaultPaths,
  buildCanonicalModelMap,
  fetchAa,
  fetchBenchlm,
  fetchFromCache,
  fetchLlmStats,
  loadBudget,
  loadModelMap,
  mergeBenchmarks,
  nextSeedVersion,
  validateModelMapTargets,
  type ModelMap,
  type RankingSource,
  type SourceResult,
} from '../src/ranking-fetch.ts';
import { isEntryPoint } from './cli-args.ts';
import type { SeedCatalog } from '../src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_ROOT = path.resolve(__dirname, '..');

const ALL_SOURCES: RankingSource[] = ['aa', 'benchlm', 'llmstats'];

interface Options {
  dryRun: boolean;
  apply: boolean;
  seedPath: string;
  mapPath: string;
  budgetPath: string;
  sources: RankingSource[];
  offline: boolean;
}

export class UsageError extends Error {}

function usageError(message: string): never {
  throw new UsageError(message);
}

function printUsageError(message: string): void {
  console.error(`error: ${message}`);
  console.error(
    'usage: node scripts/fetch-rankings.ts [--dry-run] [--apply] [--seed <path>] [--map <path>] [--budget <path>] [--sources aa,benchlm,llmstats] [--offline]',
  );
}

/** Mirror src/index.ts's tiny .env loader (no dependency): keys may live
 *  in catalog/.env. Shell environment wins over .env. */
function loadDotEnv(): void {
  // BOTH files load (catalog/.env first, then repo-root .env): different
  // keys live in each. Shell environment wins over both.
  applyEnvFiles([
    path.join(CATALOG_ROOT, '.env'),
    path.join(CATALOG_ROOT, '..', '.env'),
  ]);
}

export function parseArgs(argv: string[]): Options {
  const defaults = defaultPaths();
  let sawDryRun = false;
  let sawApply = false;
  const opts: Options = {
    dryRun: true,
    apply: false,
    seedPath: path.join(CATALOG_ROOT, 'data', 'seed-catalog.json'),
    mapPath: defaults.map,
    budgetPath: defaults.budget,
    sources: [...ALL_SOURCES],
    offline: false,
  };
  const showHelp = (): never => {
    console.log(
      'node scripts/fetch-rankings.ts [--dry-run] [--apply] [--seed <path>] [--map <path>] [--budget <path>] [--sources aa,benchlm,llmstats] [--offline]\n' +
        'Default is --dry-run (prints what would change; seed untouched). --apply writes the seed back with a .bak backup first.',
    );
    process.exit(0);
  };
  const valueFlags = new Set(['seed', 'map', 'budget', 'sources']);
  const setValue = (name: string, value: string): void => {
    if (!value) usageError(`--${name} needs a value`);
    if (name === 'seed') opts.seedPath = path.resolve(value);
    else if (name === 'map') opts.mapPath = path.resolve(value);
    else if (name === 'budget') opts.budgetPath = path.resolve(value);
    else if (name === 'sources') {
      const list = value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as RankingSource[];
      if (list.length === 0)
        usageError('--sources needs at least one of aa,benchlm,llmstats');
      for (const s of list) {
        if (!ALL_SOURCES.includes(s))
          usageError(`unknown source "${s}" (want aa, benchlm, llmstats)`);
      }
      opts.sources = list;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help' || token === '--h') showHelp();
    if (token === '--dry-run') {
      sawDryRun = true;
      continue;
    }
    if (token === '--apply') {
      sawApply = true;
      continue;
    }
    if (token === '--offline') {
      opts.offline = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (!valueFlags.has(name)) usageError(`unknown flag ${token}`);
      if (eq !== -1) {
        setValue(name, token.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--') || next === '-h') {
          usageError(`--${name} needs a value`);
        }
        setValue(name, next);
        i++;
      }
      continue;
    }
    if (token.startsWith('-')) usageError(`unknown flag ${token}`);
    usageError(`unexpected argument ${token}`);
  }
  // --dry-run wins regardless of order: a wrapper appending --apply to a base
  // command carrying --dry-run must never turn it into a write.
  if (sawDryRun) {
    opts.dryRun = true;
    opts.apply = false;
  } else if (sawApply) {
    opts.dryRun = false;
    opts.apply = true;
  }
  return opts;
}

function printSourceReport(result: SourceResult): void {
  const label =
    result.source === 'aa'
      ? 'AA'
      : result.source === 'benchlm'
        ? 'BenchLM'
        : 'LLM Stats';
  console.log(
    `  ${label}: ${result.rawCount} rows, ${result.matchedCount} catalog models scored` +
      (result.partial
        ? ' (PARTIAL — source paginated past the single request; see ranking-fetch.ts)'
        : '') +
      (result.fromCache ? ' (from cache, no network)' : '') +
      ` [${result.version}, fetched ${result.fetchedAt}]`,
  );
  if (result.unmatched.length > 0) {
    const shown = result.unmatched.slice(0, 50);
    console.log(
      `    unmatched source rows (${result.unmatched.length}): ${shown.join('; ')}${result.unmatched.length > 50 ? '; …' : ''}`,
    );
    console.log(
      '    (Canonical-slug matching already failed for these — add exact mappings to the model map only when certain it is the same model variant. Unmatched stays Unranked.)',
    );
  }
  if (result.unscored.length > 0) {
    console.log(
      `    rows with no parseable score (${result.unscored.length}): ${result.unscored.slice(0, 20).join('; ')}`,
    );
  }
}

async function main(): Promise<number> {
  loadDotEnv();
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      printUsageError(err.message);
      return 2;
    }
    throw err;
  }
  const paths = defaultPaths();

  let seed: SeedCatalog;
  try {
    seed = loadSeed(opts.seedPath);
  } catch (err) {
    console.error(
      `error: cannot load seed catalog at ${opts.seedPath}: ${(err as Error).message}`,
    );
    return 1;
  }
  let map: ModelMap;
  try {
    map = loadModelMap(opts.mapPath);
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 1;
  }
  const catalogKeys = new Set(
    seed.models.map((m) => `${m.platform}:${m.modelId}`),
  );
  const unknownTargets = validateModelMapTargets(map, catalogKeys);
  // Canonical-slug fallback index from the seed (freellmapi-proven join):
  // hand-map entries still win on exact lookup inside the fetchers.
  map = buildCanonicalModelMap(map, seed.models);
  if (unknownTargets.length > 0) {
    console.warn(
      `warning: model map targets ${unknownTargets.length} catalog key(s) not in the seed: ${unknownTargets.join(', ')} (stale entries — inert, but clean them up)`,
    );
  }

  const results: SourceResult[] = [];
  const skipped: string[] = [];
  let failed = false;

  for (const source of opts.sources) {
    try {
      if (source === 'aa') {
        const key =
          process.env[ENV_AA_KEY] || process.env[ENV_AA_KEY_ALIAS] || '';
        if (opts.offline) {
          const cached = fetchFromCache('aa', paths.cacheAa, map);
          if (!cached) {
            skipped.push(
              'aa (offline: no cache at data/catalog.ranking-cache-aa.json)',
            );
            continue;
          }
          results.push(cached);
          continue;
        }
        if (!key) {
          skipped.push(
            `aa (no ${ENV_AA_KEY} or ${ENV_AA_KEY_ALIAS} in environment)`,
          );
          continue;
        }
        results.push(
          await fetchAa(key, map, {
            budgetPath: opts.budgetPath,
            cachePath: paths.cacheAa,
          }),
        );
      } else if (source === 'benchlm') {
        const key =
          process.env[ENV_BENCHLM_KEY] ||
          process.env[ENV_BENCHLM_KEY_ALIAS] ||
          '';
        if (opts.offline) {
          const cached = fetchFromCache('benchlm', paths.cacheBenchlm, map);
          if (!cached) {
            skipped.push(
              'benchlm (offline: no cache at data/catalog.ranking-cache-benchlm.json)',
            );
            continue;
          }
          results.push(cached);
          continue;
        }
        if (!key) {
          skipped.push(
            `benchlm (no ${ENV_BENCHLM_KEY} or ${ENV_BENCHLM_KEY_ALIAS} in environment)`,
          );
          continue;
        }
        results.push(
          await fetchBenchlm(key, map, {
            budgetPath: opts.budgetPath,
            cachePath: paths.cacheBenchlm,
          }),
        );
      } else {
        const key =
          process.env[ENV_LLMSTATS_KEY] ||
          process.env[ENV_LLM_STATS_API_KEY] ||
          '';
        if (opts.offline) {
          const cached = fetchFromCache('llmstats', paths.cacheLlmstats, map);
          if (!cached) {
            skipped.push(
              'llmstats (offline: no cache at data/catalog.ranking-cache-llmstats.json)',
            );
            continue;
          }
          results.push(cached);
          continue;
        }
        if (!key) {
          skipped.push(
            `llmstats (no ${ENV_LLMSTATS_KEY} or ${ENV_LLM_STATS_API_KEY} in environment)`,
          );
          continue;
        }
        results.push(
          await fetchLlmStats(key, map, { cachePath: paths.cacheLlmstats }),
        );
      }
    } catch (err) {
      failed = true;
      if (err instanceof RankingFetchError) {
        console.error(
          `error: ${source} fetch failed [${err.code}]: ${err.message}`,
        );
      } else {
        console.error(
          `error: ${source} fetch failed: ${(err as Error).message}`,
        );
      }
    }
  }

  console.log(
    `\nRanking fetch — ${opts.dryRun ? 'DRY RUN (seed untouched)' : 'APPLY'} — seed ${opts.seedPath}`,
  );
  for (const r of results) printSourceReport(r);
  for (const s of skipped) console.log(`  skipped: ${s}`);
  if (results.length === 0) {
    console.log('nothing fetched — no changes.');
    return failed ? 1 : 0;
  }

  const merged = mergeBenchmarks(seed, results);
  const chatTotal = seed.models.filter(
    (m) => (m.modality ?? 'text') === 'text',
  ).length;
  const scoredAfter = seed.models.filter((m) => {
    const key = `${m.platform}:${m.modelId}`;
    const b = merged.seed.models.find(
      (x) => `${x.platform}:${x.modelId}` === key,
    )?.benchmarks;
    return b && (b.aa != null || b.llmstats != null || b.benchlm != null);
  }).length;
  console.log(
    `\nmerge: ${merged.changed.length} model(s) would change benchmarks, ${merged.matched.length} matched this run`,
  );
  console.log(
    `coverage after merge: ${scoredAfter}/${chatTotal} chat models carry ≥1 benchmark source (${chatTotal - scoredAfter} Unranked)`,
  );
  for (const key of merged.changed) {
    const before = seed.models.find(
      (m) => `${m.platform}:${m.modelId}` === key,
    )?.benchmarks;
    const after = merged.seed.models.find(
      (m) => `${m.platform}:${m.modelId}` === key,
    )?.benchmarks;
    console.log(
      `  ${key}: ${JSON.stringify(before ?? null)} -> ${JSON.stringify(after)}`,
    );
  }
  if (merged.changed.length === 0)
    console.log('  (no benchmark values changed — seed already up to date)');

  // Budget state after the run (budget + cache files ARE written even on a
  // dry run — they record quota actually consumed; only the seed is untouched).
  try {
    const budget = loadBudget(opts.budgetPath);
    const nowMs = Date.now();
    for (const source of ['aa', 'benchlm'] as const) {
      const status = budgetStatus(budget, source, nowMs);
      console.log(
        `budget ${source}: ${status.used}/${status.limit} used, ${status.remaining} remaining, resets ${status.resetsAt}`,
      );
    }
  } catch (err) {
    console.warn(
      `warning: could not read budget file: ${(err as Error).message}`,
    );
  }

  if (opts.dryRun) {
    console.log(
      '\ndry run — seed NOT written. Re-run with --apply to write it (a .bak backup is written first).',
    );
    return failed ? 1 : 0;
  }

  if (merged.changed.length === 0) {
    console.log('no changes — seed untouched, no backup written.');
    return failed ? 1 : 0;
  }
  const backupPath = `${opts.seedPath}.bak`;
  fs.copyFileSync(opts.seedPath, backupPath);
  // Bump the version: the router's same-as-applied guard keys on it, so a
  // benchmarks-only change without a bump would never be picked up.
  merged.seed.version = nextSeedVersion(merged.seed.version);
  // Atomic write: the running feed reloads on mtime change, so a torn
  // direct write could be read mid-flight. Temp file + rename in the same
  // directory is atomic on POSIX.
  const tmpPath = `${opts.seedPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(merged.seed, null, 2) + '\n');
  fs.renameSync(tmpPath, opts.seedPath);
  console.log(
    `\nwrote ${opts.seedPath} (${merged.changed.length} models changed; version ${merged.seed.version}; backup at ${backupPath})`,
  );
  return failed ? 1 : 0;
}

// Only run when this file is the entry point. The guard compares realpaths
// (see isEntryPoint), so a run through a symlinked path still starts main();
// importing this module to reuse a helper does not fetch anything.
if (isEntryPoint(import.meta.url)) process.exitCode = await main();
