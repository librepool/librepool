import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Deprecated FreeLLMAPI-era names, accepted for one release. When the new
// LIBREPOOL_* name is unset and the old name is set, the old value is copied
// across and a warning is logged; the new name always wins when both are set.
// The old names are left in place in process.env so code that still reads
// them (e.g. the feed-service agent's files) keeps working during the move.
import { DEPRECATED_ENV_ALIASES } from './lib/deprecated-env-aliases.js';

export { DEPRECATED_ENV_ALIASES } from './lib/deprecated-env-aliases.js';

function applyDeprecatedEnvAliases(): void {
  for (const [oldName, newName] of Object.entries(DEPRECATED_ENV_ALIASES)) {
    const oldValue = process.env[oldName];
    if (oldValue === undefined) continue;
    if (process.env[newName] === undefined) process.env[newName] = oldValue;
    console.warn(`[config] ${oldName} is deprecated; use ${newName} instead.`);
  }
}

// LIBREPOOL_ENV_PATH lets embedders (e.g. the desktop app, where __dirname sits
// inside a bundle) point at an explicit .env — or at nothing: dotenv silently
// no-ops on a missing file either way.
dotenv.config({
  path:
    process.env.LIBREPOOL_ENV_PATH
    ?? process.env.FREEAPI_ENV_PATH
    ?? path.resolve(__dirname, '../../.env'),
});

// Aliases are applied after dotenv loads so old names from the .env file are
// honoured too, not just ones inherited from the shell.
applyDeprecatedEnvAliases();
