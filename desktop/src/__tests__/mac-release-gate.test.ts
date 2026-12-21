import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const yaml = createRequire(import.meta.url)('js-yaml');
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
type Step = { name?: string; if?: string; run?: string };
const workflow = yaml.load(
  readFileSync(join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8'),
) as {
  env?: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
};
const step = (job: string, name: string) =>
  workflow.jobs[job].steps.find((s) => s.name === name)!;

// macOS blocks an unsigned download as "damaged", so a release carries Mac files only when they are signed.
describe('macOS files in a desktop release', () => {
  it('attaches them only when the signing certificate secret exists', () => {
    expect(workflow.env?.MACOS_SIGNED).toBe(
      "${{ secrets.MACOS_CSC_LINK != '' }}",
    );
    expect(
      step('macos-release', 'Attach both macOS installers to release').if,
    ).toBe(
      "startsWith(github.ref, 'refs/tags/') && env.MACOS_SIGNED == 'true'",
    );
  });

  // Runs the publish job's real shell, with a stand-in for `gh`.
  describe.skipIf(process.platform === 'win32')('published checksums', () => {
    function checksums(signed: 'true' | 'false'): string {
      const dir = mkdtempSync(join(tmpdir(), 'mac-release-gate-'));
      try {
        mkdirSync(join(dir, 'desktop/scripts'), { recursive: true });
        copyFileSync(
          join(repoRoot, 'desktop/scripts/release-checksums.mjs'),
          join(dir, 'desktop/scripts/release-checksums.mjs'),
        );
        for (const file of [
          'macos-installer-arm64/LibrePool-arm64.dmg',
          'macos-installer-x64/LibrePool-x64.zip',
          'windows-installer/LibrePool-Setup.exe',
          'linux-installer/LibrePool.deb',
        ]) {
          mkdirSync(join(dir, 'release-artifacts', dirname(file)), {
            recursive: true,
          });
          writeFileSync(join(dir, 'release-artifacts', file), file);
        }
        writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho notes\n', {
          mode: 0o755,
        });
        const run = step(
          'publish',
          'Attach SHA-256 checksums and update release notes',
        ).run!;
        const result = spawnSync('bash', ['-c', run], {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            RUNNER_TEMP: dir,
            GITHUB_REF_NAME: 'v1.0.0',
            MACOS_SIGNED: signed,
          },
          encoding: 'utf8',
          timeout: 10_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('list only Windows and Linux files when unsigned', () => {
      const sums = checksums('false');
      expect(sums).toContain('LibrePool-Setup.exe');
      expect(sums).toContain('LibrePool.deb');
      expect(sums).not.toContain('LibrePool-arm64.dmg');
      expect(sums).not.toContain('LibrePool-x64.zip');
    });

    it('list the Mac files too when signed', () => {
      const sums = checksums('true');
      expect(sums).toContain('LibrePool-arm64.dmg');
      expect(sums).toContain('LibrePool-x64.zip');
    });
  });
});
