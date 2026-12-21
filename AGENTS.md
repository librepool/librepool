# AGENTS.md

LibrePool is a local-first router over free LLM API tiers. Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing
code, and [GLOSSARY.md](GLOSSARY.md) for the domain words.

## Layout

| Path | What | npm workspace |
|---|---|---|
| `shared/` | Types shared by the others (`types.ts`, no build step) | yes |
| `server/` | Express + better-sqlite3 router and admin API | yes |
| `client/` | React + Vite dashboard | yes |
| `cli/` | `librepool` CLI: agent config generators | yes |
| `catalog/` | Signed model catalog and license service | **no**, install separately |
| `desktop/` | Electron app | **no**, install separately |
| `site/` | librepool.com: static page, no build step, tests in `npm run test:site` | no |

`npm test` and CI do **not** cover `catalog/` or `desktop/`. Run theirs yourself when you touch them.

## Commands

Root Node is `>=20.18 <25` (`.nvmrc`: 22). From the repo root:

```bash
npm ci
npm run dev                        # server :3001, dashboard :5173
npm test                           # bootstrap, hook, server, cli, client (includes check:i18n)
npm test -w server -- <name>       # one server test file; same with -w cli, -w client
npm run test:migrations
npm run test:cli-package           # pack the CLI, install it and start it (CI runs this)
npm run lint                       # server, cli and client
npm run build
```

`catalog/` needs Node `>=22.18` (its tests run `.ts` directly):

```bash
cd catalog && npm ci && npm test && npm run typecheck && npm run format:check
```

`desktop/` tests import `server/src`, so install the root first:

```bash
npm ci && cd desktop && npm ci && npm test && npm run format:check
```

`catalog/` and `desktop/` use Prettier (`npm run format` to rewrite); the other
workspaces are not formatted yet.

## Tests

- Server: set `process.env.ENCRYPTION_KEY = '0'.repeat(64)`, call `initDb(':memory:')`, then `createApp()`.
  See `server/src/__tests__/routes/responses.test.ts`.
- Mock only the boundary: `global.fetch` for upstream providers (let localhost through), or `routeRequest`.
- Assert observable behaviour (HTTP status, DB rows, file contents), never that a mock returned its input.
- A behaviour change ships a test that fails without it. A refactor's tests pass before and after.

## Rules

- Schema changes are new files in `server/src/db/migrations/`, registered in `server/src/db/migrate/defaults.ts` and
  `server/src/__tests__/db/migrate/roundtrip.test.ts`. Never edit an applied migration.
- Adding a provider: follow the checklist in CONTRIBUTING.md.
- Translations: `client/src/i18n/locales/en.json` is the source; every locale mirrors its keys.
- Some `freellmapi` names stay on purpose so existing installs keep working: the `FREELLMAPI_*` env aliases and the
  Docker volume name. Do not rename them. The desktop data folder is `LibrePool`, not upstream's `FreeLLMAPI`.

## Upstream

This is a fork of `tashfeenahmed/freellmapi` and still takes changes from it.

```bash
git remote add upstream https://github.com/tashfeenahmed/freellmapi.git && git fetch upstream   # read only
```

- Port with `git cherry-pick -x <sha>`. Upstream code and tests may use `FREEAPI_*` / `FREELLMAPI_*` names or
  "FreeLLMAPI" text where this fork uses `LIBREPOOL_*` and "LibrePool".
- Keep diffs in the large shared files (`routes/proxy.ts`, `services/router.ts`, `routes/keys.ts`) small. Do not split
  or reformat them.
- Open PRs with `gh pr create -R librepool/librepool --base main`. The default target of a fork is upstream.
