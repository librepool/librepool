import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { GpuRecoveryState } from './gpu-recovery.js';

export interface DesktopConfig {
  port?: number;
  theme?: 'dark' | 'light' | 'system';
  // BCP-47 locale mirrored from the dashboard (en, zh-CN, fr, es, pt-BR).
  locale?: string;
  // Bind the embedded server to 0.0.0.0 instead of 127.0.0.1 so other devices
  // on the LAN / Tailscale can reach it (#442, #418). Off by default: exposes
  // the API, guarded only by the unified key. Applied at next server start.
  lanAccess?: boolean;
  // App version the "macOS is hiding your menu-bar icon" notice was last shown
  // for (#807). Explaining the fix once per version is enough; the tray can stay
  // hidden for as long as the user wants it hidden.
  trayHiddenNoticeVersion?: string;
  // Show the app in the Dock as well as the menu bar. On by default: the tray
  // icon alone is a poor "is it running?" signal, and macOS 26 can hide it
  // outright (#807). Users who want the lean menu-bar-only look turn it off.
  showInDock?: boolean;
  // Set once the dashboard has been opened at startup to show a first-time
  // Windows user the app is running; the tray icon starts out hidden in the
  // overflow flyout there (#1353).
  launchDashboardShown?: boolean;
  // Windows GPU-process recovery step for one app version (#1759). See
  // gpu-recovery.ts.
  gpuRecovery?: GpuRecoveryState;
}

/** The database, config and logs live here. Our own folder: FreeLLMAPI's desktop app uses <appData>/FreeLLMAPI. */
export function setDataDir(): void {
  app.setPath('userData', path.join(app.getPath('appData'), 'LibrePool'));
}

function configPath(): string {
  return path.join(app.getPath('userData'), 'config.json');
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  );
}

type BooleanField = 'lanAccess' | 'showInDock' | 'launchDashboardShown';

const BOOLEAN_FIELDS = [
  'lanAccess',
  'showInDock',
  'launchDashboardShown',
] as const satisfies readonly BooleanField[];

function isFieldTypeValid(
  key: BooleanField | 'trayHiddenNoticeVersion',
  value: unknown,
): boolean {
  return key === 'trayHiddenNoticeVersion'
    ? typeof value === 'string'
    : typeof value === 'boolean';
}

const GPU_RECOVERY_STEPS = [
  'repair',
  'repaired',
  'no-sandbox',
  'no-gpu',
] as const;

function isValidGpuRecovery(value: unknown): value is GpuRecoveryState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.version === 'string' &&
    (GPU_RECOVERY_STEPS as readonly unknown[]).includes(state.step)
  );
}

export function loadConfig(): DesktopConfig {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    const cfg = { ...(parsed as Record<string, unknown>) } as DesktopConfig;
    // A hand-edited or damaged port would otherwise become a Unix socket path
    // ("abc") or an out-of-range scan start; drop it so callers fall back to
    // DEFAULT_PORT. Other fields keep their existing best-effort behaviour.
    if (cfg.port !== undefined && !isValidPort(cfg.port)) delete cfg.port;
    // Same reasoning for the flags and strings: a hand-edited "false" is truthy
    // and would bind the server to 0.0.0.0 (#1104), and a bogus GPU recovery
    // step would stall the recovery state machine, so drop anything mistyped.
    for (const key of BOOLEAN_FIELDS) {
      if (cfg[key] !== undefined && !isFieldTypeValid(key, cfg[key]))
        delete cfg[key];
    }
    if (
      cfg.trayHiddenNoticeVersion !== undefined &&
      !isFieldTypeValid('trayHiddenNoticeVersion', cfg.trayHiddenNoticeVersion)
    )
      delete cfg.trayHiddenNoticeVersion;
    if (cfg.gpuRecovery !== undefined && !isValidGpuRecovery(cfg.gpuRecovery))
      delete cfg.gpuRecovery;
    return cfg;
  } catch {
    return {};
  }
}

export function saveConfig(cfg: DesktopConfig): void {
  const target = configPath();
  const dir = path.dirname(target);
  let tmp: string | null = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Write beside the target and rename into place: a crash or full disk
    // mid-write leaves the last good config intact instead of truncated JSON.
    tmp = path.join(
      dir,
      `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(cfg, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    tmp = null;
    // Persist the rename itself on POSIX; Windows cannot open a directory this way.
    if (process.platform !== 'win32') {
      try {
        const dirFd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        /* best effort */
      }
    }
  } catch (err) {
    if (tmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* best effort */
      }
    }
    console.warn('[desktop] could not persist config:', err);
  }
}
