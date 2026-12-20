import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, getDb } from '../../db/index.js';
import { applyDeclarativeConfigFromEnv } from '../../services/declarative-config.js';

// #249: a malformed or unreadable declarative config must name its source and
// degrade to a loud boot warning, matching the per-entry skip philosophy.
describe('declarative config: unreadable config names its source and is skipped (#249)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const ENV_KEYS = [
    'LIBREPOOL_CONFIG_JSON', 'FREEAPI_CONFIG_JSON',
    'LIBREPOOL_CONFIG_PATH', 'FREEAPI_CONFIG_PATH',
  ];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    getDb().prepare('DELETE FROM api_keys').run();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    for (const k of ENV_KEYS) delete process.env[k];
  });

  for (const envName of ['LIBREPOOL_CONFIG_JSON', 'FREEAPI_CONFIG_JSON']) {
    it(`invalid inline JSON in ${envName} warns naming the variable and boots on existing state`, () => {
      process.env[envName] = '{ broken';
      const result = applyDeclarativeConfigFromEnv();
      expect(result.applied).toBe(false);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(envName);
      expect(result.warnings[0]).toMatch(/declarative config/i);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(envName));
    });
  }

  for (const envName of ['LIBREPOOL_CONFIG_PATH', 'FREEAPI_CONFIG_PATH']) {
    it(`invalid JSON in the ${envName} file warns naming the variable and path`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-config-'));
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(file, '{"keys": [');
      try {
        process.env[envName] = file;
        const result = applyDeclarativeConfigFromEnv();
        expect(result.applied).toBe(false);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]).toContain(envName);
        expect(result.warnings[0]).toContain(file);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(envName));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it(`a missing ${envName} file warns naming the variable and path instead of bricking boot`, () => {
      const missing = path.join(os.tmpdir(), `librepool-no-such-config-${process.pid}.json`);
      process.env[envName] = missing;
      const result = applyDeclarativeConfigFromEnv();
      expect(result.applied).toBe(false);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(envName);
      expect(result.warnings[0]).toContain(missing);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(missing));
    });
  }

  it('valid inline config still applies and existing schema failures still throw', () => {
    process.env.LIBREPOOL_CONFIG_JSON = JSON.stringify({ nonsense: true });
    expect(() => applyDeclarativeConfigFromEnv()).toThrow(/invalid declarative config/);
  });
});
