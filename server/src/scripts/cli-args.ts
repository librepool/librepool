/**
 * Tiny strict argument parser shared by the server operator scripts.
 *
 * Mirrors catalog/scripts/cli-args.ts (the catalog is a separate install, so it
 * cannot be imported here). Supports both `--flag value` and `--flag=value`,
 * rejects missing or flag-like values, unknown flags, values passed to boolean
 * flags, and unexpected positional arguments. Callers turn a thrown UsageError
 * into a usage message and exit code 2.
 */

import { realpathSync } from 'fs';
import { fileURLToPath } from 'url';

export class UsageError extends Error {}

/**
 * Whether a token would be parsed as a flag rather than read as a value.
 * Deliberately narrow: only `--long` forms and known single-dash aliases
 * (`-h`) count, so values such as `-report.json` or `-1` stay usable.
 */
function isFlagLike(token: string, aliases: Readonly<Record<string, string>>) {
  return (
    token.startsWith('--') ||
    (token.startsWith('-') && aliases[token] !== undefined)
  );
}

/**
 * True when `moduleUrl` is the process entry point. Compares realpaths so a
 * script invoked through a symlink still runs its `main()`.
 */
export function isEntryPoint(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

export interface FlagSpec {
  /** Names of flags that take a value (may be repeated with `values()`). */
  values?: readonly string[];
  /** Names of boolean flags (no value allowed). */
  booleans?: readonly string[];
  /** Extra flag aliases mapped to the canonical name, e.g. `h` -> `help`. */
  aliases?: Readonly<Record<string, string>>;
}

export interface ParsedArgs {
  /** Last value given for a value flag, or undefined when absent. */
  value(name: string): string | undefined;
  /** All values given for a repeatable value flag, in argv order. */
  values(name: string): string[];
  /** Whether a boolean flag was given. */
  flag(name: string): boolean;
}

export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
  const valueFlags = new Set(spec.values ?? []);
  const booleanFlags = new Set(spec.booleans ?? []);
  const aliases: Record<string, string> = {};
  for (const [alias, canonical] of Object.entries(spec.aliases ?? {})) {
    aliases[alias] = canonical;
    aliases[`-${alias}`] = canonical;
    if (!booleanFlags.has(canonical) && !valueFlags.has(canonical)) {
      throw new Error(
        `internal error: alias ${alias} points at unknown flag ${canonical}`,
      );
    }
  }
  const values = new Map<string, string[]>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    let name: string | undefined;
    let inlineValue: string | undefined;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (eq !== -1) inlineValue = token.slice(eq + 1);
      name = aliases[name] ?? name;
    } else if (token.startsWith('-') && token.length > 1) {
      const eq = token.indexOf('=');
      const raw = eq === -1 ? token.slice(1) : token.slice(1, eq);
      if (eq !== -1) inlineValue = token.slice(eq + 1);
      const canonical = aliases[`-${raw}`];
      if (!canonical) throw new UsageError(`unknown flag ${token}`);
      name = canonical;
    } else {
      throw new UsageError(`unexpected argument ${token}`);
    }

    if (booleanFlags.has(name)) {
      if (inlineValue !== undefined) {
        throw new UsageError(`--${name} does not take a value`);
      }
      flags.add(name);
      continue;
    }
    if (!valueFlags.has(name)) throw new UsageError(`unknown flag ${token}`);

    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`--${name} needs a value`);
      value = next;
      i++;
    }
    // Reject empty and flag-like values in both the space and the `=` forms,
    // so `--db --dry-run` and `--db=--dry-run` fail the same way instead of
    // silently treating a flag as a path.
    if (!value.trim() || isFlagLike(value, aliases)) {
      throw new UsageError(`--${name} needs a value`);
    }
    const list = values.get(name) ?? [];
    list.push(value);
    values.set(name, list);
  }

  return {
    value: (name) => {
      const list = values.get(name);
      return list ? list[list.length - 1] : undefined;
    },
    values: (name) => [...(values.get(name) ?? [])],
    flag: (name) => flags.has(name),
  };
}
