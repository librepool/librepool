import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/**
 * What `librepool start` adds to the environment before the bundled server
 * reads it. A value the user already set is kept.
 */
export function startEnvironment(env: NodeJS.ProcessEnv, webDir: string, version: string, homeDir = os.homedir()): void {
  if (!env.LIBREPOOL_DB_PATH?.trim()) {
    env.LIBREPOOL_DB_PATH = path.join(homeDir, '.librepool', 'librepool.db');
    // Ours to lock down, unlike a folder the user points the database at.
    env.LIBREPOOL_DB_DIR_HARDENING ||= '1';
  }
  // The server on its own listens on every interface.
  env.HOST ||= '127.0.0.1';
  env.CLIENT_DIST ||= webDir;
  env.LIBREPOOL_VERSION ||= version;
  // New versions come from npm. The GitHub check would also report the commit of
  // whatever git checkout the command happens to run in.
  env.LIBREPOOL_UPDATE_CHECK ||= 'off';
  // Empty rather than unset, so neither the shell nor a .env file decides it:
  // "development" never creates the database, "production" demands ENCRYPTION_KEY.
  // The server treats blank as production for error disclosure, matching Docker
  // and the desktop app (#114).
  env.NODE_ENV = '';
  // Otherwise the server opens by announcing a .env file inside node_modules.
  env.DOTENV_CONFIG_QUIET ||= 'true';
}

export async function startServer(nodeVersion = process.versions.node): Promise<number> {
  const major = Number(nodeVersion.split('.')[0]);
  if (major < 22 || major >= 25) {
    throw new Error(`librepool start needs Node.js 22 to 24 (found ${nodeVersion}). The other commands still work.`);
  }
  const server = new URL('./app/server.mjs', import.meta.url);
  if (!fs.existsSync(server)) {
    throw new Error('This build has no server in it. From a checkout, run: node cli/scripts/bundle-app.mjs');
  }
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  startEnvironment(process.env, fileURLToPath(new URL('./app/web', import.meta.url)), version);
  await import(server.href);
  return 0;
}
