import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  compareEnvText,
  formatEnvDriftReport,
  parseEnvNames,
  warnOnEnvDrift,
} from '../../lib/env-drift.js';

describe('env drift warnings', () => {
  it('parses active env assignments and can include commented examples', () => {
    const text = [
      'ENCRYPTION_KEY=abc',
      'export PORT=3001',
      '# DASHBOARD_ORIGINS=http://localhost:5173',
      '# just a comment',
      'lowercase=value',
    ].join('\n');

    expect(parseEnvNames(text)).toEqual(['ENCRYPTION_KEY', 'PORT']);
    expect(parseEnvNames(text, { includeCommented: true })).toEqual([
      'DASHBOARD_ORIGINS',
      'ENCRYPTION_KEY',
      'PORT',
    ]);
  });

  it('warns about missing active defaults without flagging opt-in examples', () => {
    const report = compareEnvText(
      'ENCRYPTION_KEY=abc\nPORT=3001\n',
      [
        'ENCRYPTION_KEY=your-key',
        'PORT=3001',
        'REQUEST_ANALYTICS_RETENTION_DAYS=90',
        '# LIBREPOOL_CONTEXT_HANDOFF=on_model_switch',
      ].join('\n'),
    );

    expect(report.missingDocumentedDefaults).toEqual(['REQUEST_ANALYTICS_RETENTION_DAYS']);
    expect(report.unknownKeys).toEqual([]);
  });

  it('reports unknown keys but allows known env-only settings', () => {
    const report = compareEnvText(
      [
        'ENCRYPTION_KEY=abc',
        'PORT=3001',
        'OLD_FLAG=true',
        'NODE_ENV=production',
        'PROVIDER_DAILY_REQUEST_CAP_GROQ=50',
      ].join('\n'),
      'ENCRYPTION_KEY=your-key\nPORT=3001\n# HOST=::\n',
    );

    expect(report.missingDocumentedDefaults).toEqual([]);
    expect(report.unknownKeys).toEqual(['OLD_FLAG']);
  });

  it('formats a compact, non-fatal warning', () => {
    const lines = formatEnvDriftReport({
      missingDocumentedDefaults: ['REQUEST_ANALYTICS_MAX_ROWS'],
      unknownKeys: ['OLD_FLAG'],
    });

    expect(lines).toEqual([
      '[config] .env check: 1 documented default missing; 1 unrecognised key. Startup continues.',
      '[config]   missing from .env: REQUEST_ANALYTICS_MAX_ROWS',
      '[config]   not in .env.example: OLD_FLAG',
      '[config]   Compare .env.example when you next edit your config.',
    ]);
  });

  it('logs once per formatted line when both files exist', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-env-drift-'));
    const envPath = path.join(dir, '.env');
    const examplePath = path.join(dir, '.env.example');
    fs.writeFileSync(envPath, 'ENCRYPTION_KEY=abc\nPORT=3001\nOLD_FLAG=true\n');
    fs.writeFileSync(examplePath, 'ENCRYPTION_KEY=your-key\nPORT=3001\nREQUEST_ANALYTICS_MAX_ROWS=100000\n');
    const logger = { warn: vi.fn() };

    const report = warnOnEnvDrift({ envPath, examplePath }, logger);

    expect(report).toEqual({
      missingDocumentedDefaults: ['REQUEST_ANALYTICS_MAX_ROWS'],
      unknownKeys: ['OLD_FLAG'],
    });
    expect(logger.warn).toHaveBeenCalledTimes(4);
    expect(logger.warn).toHaveBeenNthCalledWith(1, '[config] .env check: 1 documented default missing; 1 unrecognised key. Startup continues.');
  });

  it('recognises every deprecated env alias and still flags genuinely unknown names (#285)', () => {
    // Derive the expected alias list from env.ts's single source of truth by
    // checking the full legacy set; free-standing lists would drift again.
    const aliasNames = [
      'FREEAPI_ENV_PATH',
      'FREEAPI_DB_PATH',
      'FREEAPI_DB_DIR_HARDENING',
      'FREEAPI_DB_BACKUP_PATH',
      'FREEAPI_DB_BACKUP_URL',
      'FREEAPI_DB_BACKUP_TOKEN',
      'FREEAPI_DB_BACKUP_KEY',
      'FREEAPI_DB_BACKUP_INTERVAL_MS',
      'FREEAPI_DB_BACKUP_TARGET',
      'FREEAPI_CONFIG_PATH',
      'FREEAPI_CONFIG_JSON',
      'FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS',
      'FREEAPI_PROXY_LOCAL_DESTINATIONS',
      'FREEAPI_DESKTOP',
      'FREEAPI_VERSION',
      'FREELLMAPI_COMPRESSION',
      'FREELLMAPI_CONTEXT_HANDOFF',
      'FREELLMAPI_COMMIT_SHA',
      'FREELLMAPI_INSTALL_METHOD',
      'FREELLMAPI_UPDATE_CHECK',
      'FREELLMAPI_UPDATE_GITHUB_TOKEN',
      'FREELLMAPI_SELF_UPDATE_URL',
      'FREELLMAPI_SELF_UPDATE_TOKEN',
    ];
    const envText = ['ENCRYPTION_KEY=abc', 'PORT=3001', ...aliasNames.map(n => `${n}=x`), 'OLD_FLAG=true', 'LIBREPOOL_DIR=/tmp', 'FREELLMAPI_DIR=/tmp'].join('\n');
    const report = compareEnvText(envText, 'ENCRYPTION_KEY=your-key\nPORT=3001\n');
    expect(report.unknownKeys).toEqual(['FREELLMAPI_DIR', 'LIBREPOOL_DIR', 'OLD_FLAG']);
  });

  it('stays quiet when .env is absent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-env-drift-'));
    const logger = { warn: vi.fn() };

    expect(warnOnEnvDrift({
      envPath: path.join(dir, '.env'),
      examplePath: path.join(dir, '.env.example'),
    }, logger)).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('env documentation completeness (#203)', () => {
  it('documents or allowlists every uppercase process.env read in server/src', () => {
    // Platform/tool ambient variables are not operator configuration.
    const IGNORED_AMBIENT = new Set(['CI', 'KUBERNETES_SERVICE_HOST', 'SystemRoot']);
    const src = new URL('../../', import.meta.url);
    const names = new Set<string>();
    const walk = (dir: URL) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(url);
          continue;
        }
        if (!/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
        if (/\.(?:test|spec)\./.test(entry.name)) continue;
        const text = fs.readFileSync(url, 'utf8');
        for (const m of text.matchAll(/process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])/g)) {
          const name = m[1] ?? m[2];
          if (/^[A-Z][A-Z0-9_]*$/.test(name) && !IGNORED_AMBIENT.has(name)) names.add(name);
        }
      }
    };
    walk(src);

    const exampleText = fs.readFileSync(new URL('../../.env.example', src), 'utf8');
    const report = compareEnvText([...names].sort().map(n => `${n}=1`).join('\n'), exampleText);
    expect(report.unknownKeys).toEqual([]);
  });
});
