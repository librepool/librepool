import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterRuleSchema, type ToolFilterRule } from './filter-definitions.js';

function hasValidRegexes(rule: ToolFilterRule): boolean {
  const check = (pattern: string, flags = 'i'): boolean => {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      return false;
    }
  };
  return (
    rule.detect.content.every(p => check(p, 'im')) &&
    rule.dropLines.every(d => check(d.pattern) && (!d.unless || check(d.unless))) &&
    rule.keepLines.every(p => check(p))
  );
}

let cacheKey = '';
let cachedFingerprint = '';
let cached: ToolFilterRule[] = [];

function readFilterFile(file: string): ToolFilterRule[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const values = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { filters?: unknown }).filters)
          ? (parsed as { filters: unknown[] }).filters
          : [parsed]);
    return values.flatMap(value => {
      const result = filterRuleSchema.safeParse(value);
      return result.success && hasValidRegexes(result.data) ? [result.data] : [];
    });
  } catch {
    return [];
  }
}

/** Cheap "did any input change?" signature: entry names plus each file's
 *  mtime/size, and the optional project file's mtime/size. Only stats, never
 *  file contents, so an unchanged directory costs a few syscalls per apply
 *  and an edit to an existing filter file is still noticed (directory mtime
 *  alone does not change when a file's contents change). */
function computeFingerprint(userDir: string, projectFile: string | null): string {
  const parts: string[] = [];
  try {
    const names = fs.readdirSync(userDir).filter(name => name.endsWith('.json')).sort();
    for (const name of names) {
      try {
        const stat = fs.statSync(path.join(userDir, name), { bigint: true });
        parts.push(`u:${name}:${stat.mtimeNs}:${stat.size}`);
      } catch {
        parts.push(`u:${name}:missing`);
      }
    }
  } catch {
    parts.push('u:missing');
  }
  if (projectFile) {
    try {
      const stat = fs.statSync(projectFile, { bigint: true });
      parts.push(`p:${stat.mtimeNs}:${stat.size}`);
    } catch {
      parts.push('p:missing');
    }
  }
  return parts.join('|');
}

export function _clearCustomFilterCacheForTesting(): void {
  cacheKey = '';
  cachedFingerprint = '';
  cached = [];
}

export function loadCustomFilters(trustProjectFilters: boolean): ToolFilterRule[] {
  const cwd = process.cwd();
  const userDir = path.join(os.homedir(), '.librepool', 'filters');
  const projectFile = trustProjectFilters
    ? path.resolve(cwd, '.librepool', 'filters.json')
    : null;
  const key = `${userDir}:${cwd}:${trustProjectFilters}`;
  const fingerprint = computeFingerprint(userDir, projectFile);
  if (key === cacheKey && fingerprint === cachedFingerprint) return cached;
  const filters: ToolFilterRule[] = [];
  try {
    for (const name of fs.readdirSync(userDir).filter(name => name.endsWith('.json')).sort()) {
      filters.push(...readFilterFile(path.join(userDir, name)));
    }
  } catch {
    // Optional directory.
  }
  if (projectFile) {
    filters.push(...readFilterFile(projectFile));
  }
  cacheKey = key;
  cachedFingerprint = fingerprint;
  cached = filters.slice(0, 100);
  return cached;
}
