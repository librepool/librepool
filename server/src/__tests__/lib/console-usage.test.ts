import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Hot/risky production paths named by #83: these must log through lib/logger.ts.
const HOT_PATH_FILES = [
  'lib/proxy.ts',
  'routes/proxy.ts',
  'services/health.ts',
  'services/cooldown-probe.ts',
  'services/model-probe.ts',
];

// The logger implementation itself and the console redaction tap are the only
// places allowed to touch console directly as infrastructure.
const LOGGER_INFRASTRUCTURE = [
  'lib/logger.ts',
  'lib/server-logs.ts',
  'lib/log-redaction.ts',
];

// Legacy cold/auxiliary call sites that have not been migrated yet. New files
// must use lib/logger.ts; shrink this list as slices migrate.
const ALLOWED_LEGACY_CONSOLE = new Set([
  'db/index.ts',
  'db/migrate/cli.ts',
  'db/migrations/20260101_000000_legacy_baseline.ts',
  'env.ts',
  'index.ts',
  'lib/crypto.ts',
  'lib/db-backup.ts',
  'lib/fallback-loop.ts',
  'lib/image-normalize.ts',
  'lib/inbound-chat.ts',
  'lib/key-proxy.ts',
  'lib/process-safety-net.ts',
  'lib/provider-timeout.ts',
  'lib/request-log.ts',
  'lib/reset-code.ts',
  'lib/scheduler.ts',
  'lib/served-model.ts',
  'lib/setup-code.ts',
  'lib/tool-capability.ts',
  'lib/vision-gate.ts',
  'lib/wake-detect.ts',
  'middleware/errorHandler.ts',
  'providers/google.ts',
  'providers/llmtr.ts',
  'providers/mixlayer.ts',
  'providers/openai-compat.ts',
  'providers/sensenova.ts',
  'providers/zhipu.ts',
  'routes/anthropic.ts',
  'routes/auth.ts',
  'routes/gemini.ts',
  'routes/profiles.ts',
  'routes/responses.ts',
  'routes/url-tokens.ts',
  'scripts/export-catalog.ts',
  'scripts/rotate-encryption-key.ts',
  'scripts/routing-sim.ts',
  'scripts/test-all-models.ts',
  'services/backups.ts',
  'services/builtin-model-discovery.ts',
  'services/catalog-sync.ts',
  'services/custom-model-sync.ts',
  'services/decision.ts',
  'services/declarative-config.ts',
  'services/degradation.ts',
  'services/embeddings.ts',
  'services/keyless-defaults.ts',
  'services/media.ts',
  'services/model-retirement.ts',
  'services/moderation.ts',
  'services/oidc.ts',
  'services/request-retention.ts',
  'services/rerank.ts',
  'services/router.ts',
  'services/search.ts',
  'services/specialist-text.ts',
  'services/url-tokens.ts',
]);

const RAW_CONSOLE_RE = /\bconsole\.(?:log|info|warn|error|debug|trace)\s*\(/;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue;
      out.push(...walk(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('production console usage (#83)', () => {
  it('only logs through lib/logger.ts outside the legacy allowlist', () => {
    const violations: string[] = [];

    for (const file of walk(SERVER_SRC)) {
      const rel = path.relative(SERVER_SRC, file).split(path.sep).join('/');
      const source = stripComments(readFileSync(file, 'utf8'));
      const lines = source.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!RAW_CONSOLE_RE.test(lines[i]!)) continue;
        if (LOGGER_INFRASTRUCTURE.includes(rel)) continue;
        if (HOT_PATH_FILES.includes(rel)) {
          violations.push(`${rel}:${i + 1} (hot path must use logger)`);
          continue;
        }
        if (!ALLOWED_LEGACY_CONSOLE.has(rel)) {
          violations.push(`${rel}:${i + 1} (new call site must use logger)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps the named hot paths out of the legacy allowlist', () => {
    for (const rel of HOT_PATH_FILES) {
      expect(ALLOWED_LEGACY_CONSOLE.has(rel), `${rel} must not be allowlisted`).toBe(false);
      expect(LOGGER_INFRASTRUCTURE.includes(rel), `${rel} must not be infrastructure`).toBe(false);
    }
  });
});
