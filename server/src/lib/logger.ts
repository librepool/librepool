/**
 * Typed server logger (#83).
 *
 * A small safe-default wrapper over `providerLog` so operational code logs
 * through one typed API instead of calling `console.*` directly. The message
 * text and level mapping are unchanged (info→log, debug→debug, warn→warn,
 * error→error, trace→trace), so the dashboard Logs ring, its metadata filters
 * and stdout all keep the existing format. Messages are redacted before they
 * are recorded or mirrored.
 *
 * New production call sites should use `logger`; `console-usage.test.ts`
 * enforces this with an allowlist for legacy cold paths.
 */
import {
  providerLog,
  type ServerLogLevel,
  type ServerLogMeta,
} from './server-logs.js';

export type LoggerFields = ServerLogMeta;

export interface Logger {
  trace(message: string, fields?: LoggerFields): void;
  debug(message: string, fields?: LoggerFields): void;
  info(message: string, fields?: LoggerFields): void;
  warn(message: string, fields?: LoggerFields): void;
  error(message: string, fields?: LoggerFields): void;
}

export function log(level: ServerLogLevel, message: string, fields?: LoggerFields): void {
  providerLog(level, message, fields);
}

export const logger: Logger = {
  trace: (message, fields) => log('trace', message, fields),
  debug: (message, fields) => log('debug', message, fields),
  info: (message, fields) => log('info', message, fields),
  warn: (message, fields) => log('warn', message, fields),
  error: (message, fields) => log('error', message, fields),
};
