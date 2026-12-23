# LibrePool catalog feed service

The feed service is the server behind the router's catalog sync
(`server/src/services/catalog-sync.ts`). It serves the signed catalog JSON,
validates license keys, and (once wired) sells the $19/yr live feed through
Stripe. It is a **new build**, not a rebrand: no catalog server exists in the
upstream repo.

Zero runtime dependencies except the Stripe SDK (`stripe`, for checkout /
webhook / portal): otherwise Node's built-in `http` + `crypto` only, plus
`node:sqlite` for the license store. TypeScript with erasable syntax, run
directly with Node ≥ 22.18 type stripping (`node src/index.ts`) or via
`npm start`. Tests use the Node test runner. Docs for the productionized
parts live in `catalog/docs/` (license store, key rotation, scrapers,
hosting options).

## Endpoints

| Method | Path                           | Description                                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/v1/latest[?since=<version>]` | Signed catalog JSON. `Authorization: Bearer <premium_license_key>` → tier `live`; no/invalid key → tier `monthly` (the 15-day-old snapshot). `?since=<applied version>` → `304` when unchanged. Response carries `x-catalog-signature` (base64 Ed25519 over the exact response bytes). `version` is `YYYY.MM.DD`, ≥ `2026.06.07` (`MIN_CATALOG_VERSION` — the router ignores older catalogs). |
| `POST` | `/v1/checkout`                 | Creates a Stripe Checkout Session for the $19/yr annual price (`STRIPE_PRICE_ID`); the price is verified as $19 USD recurring yearly before the session is created. Returns `{url, sessionId}`.                                                                                                                                                                                               |
| `POST` | `/v1/license/activate`         | Body `{key}` → `{valid, plan, status, expiresAt, reason?}`. Plan is annual-only.                                                                                                                                                                                                                                                                                                              |
| `POST` | `/v1/license/check`            | `Authorization: Bearer <key>` → `LicenseStatus` JSON (`{valid, plan, status, expiresAt, cancelAtPeriodEnd?, checkedAtMs}`). No/invalid key → `401`.                                                                                                                                                                                                                                           |
| `POST` | `/v1/portal`                   | Body `{key}` → `{url}` real Stripe Billing Portal session for the key's stored customer. `STRIPE_PORTAL_URL` survives only as a dev fallback when the key has no customer id stored. `501` when Stripe is not configured.                                                                                                                                                                     |
| `POST` | `/v1/stripe/webhook`           | Stripe webhook receiver. Signature verified with the Stripe SDK (`STRIPE_WEBHOOK_SECRET`); `checkout.session.completed` issues the license + sends the purchase email (idempotent per subscription), subscription events flip license status. `400` on a bad signature, `501` when Stripe is not configured.                                                                                  |
| `GET`  | `/healthz`                     | Liveness only (`{ok, version}`).                                                                                                                                                                                                                                                                                                                                                              |

The public `POST` routes are rate limited in-process per client address and
route class: `/v1/checkout` 5 requests/min, `/v1/portal` 10/min,
`/v1/license/activate` 30/min and `/v1/license/check` 120/min (the desktop
polls it). Excess requests get `429` with `Retry-After` seconds and
`{"error":"rate_limited"}` before the request body is read or Stripe is
called. The signature-verified `/v1/stripe/webhook` is exempt. The buckets
live in the single feed process; a multi-instance deployment would need a
shared store or an edge limiter.

## Signing

- Ed25519 keypair. The production public key (generated on the feed host,
  fingerprint `e25af001a9f98a27`) is pinned in the router as
  `PINNED_CATALOG_PUBKEY` (`server/src/services/catalog-sync.ts`).
- **Private keys live on the feed host.** For local dev the key is
  `catalog/dev-keys/signing-private.pem` — that directory is git-ignored and
  must NEVER be committed. Production keys come from the host's secret store
  via `CATALOG_SIGNING_PRIVATE_KEY_PEM` (inline PEM, `\n` escapes) or
  `CATALOG_SIGNING_KEY_PATH`. The one allowed copy elsewhere is an
  encrypted backup the owner keeps (`catalog/docs/key-rotation.md`).
- Generate a new pair: `node scripts/generate-keypair.ts` (writes to
  `dev-keys/`; prints the public PEM to paste into the router). It refuses
  to overwrite existing key files without `--force` and prints the key
  fingerprint plus the exact `PINNED_CATALOG_PUBKEY` replacement snippet.
- Full rotation flow (generate on the host → set env → update the router
  pin → deploy feed → deploy router → live round-trip verify → retire the
  old key): `catalog/docs/key-rotation.md`. The dev keypair in `dev-keys/`
  must NEVER be used in production.
- Sign a document offline: `node scripts/sign-catalog.ts --in catalog.json [--out signed.json]`.
- The live service signs the exact bytes it serves, at request time.

## The 15-day free snapshot

LibrePool's free tier is the catalog as of 15 days ago. The monthly document
includes a model/engine/registry entry iff its `premiumSince` is absent
(grandfathered / always-free) or ≤ now − 15 days — for **every** section
(chat models, embeddings, transcription, video, search, decision).
`managedPlatforms` in the monthly document names platforms that still have
live-only rows (still inside their Premium window), so the router knows the
catalog manages them even with zero rows in that tier.

The router has no gate for chat models; it simply receives what its tier
provides. The only router-side 15-day values are display-only `freeFrom`
computations for search engines (`FREE_LAG_MS` in
`server/src/services/search.ts`, `FREE_TIER_LAG_MS` in
`client/src/lib/search.ts`). Decision models carry `premiumSince` in
`meta_json` but no `freeFrom` is computed for them anywhere (server or
client) — the feed-side filter is the only enforcement, by design.

**Snapshot cadence:** the monthly document is regenerated whenever the live
catalog version changes AND at least once every 24h (models age into the
free tier daily, not just on version bumps). Monthly regeneration is the
floor; per-version-change regeneration is the rule
(`src/catalog-store.ts`).

## Ranking (feed-side aggregate)

`src/ranking.ts` folds the benchmarked aggregate into `intelligenceRank` at
export time (plan §6 option (a)):

- Sources: Artificial Analysis Intelligence Index v5, LLM Stats TrueSkill
  rankings (mean conservative_rating over 7 categories), BenchLM BenchAlign
  Overall. Never mix versions.
- Per-source min-max normalization **per snapshot** (raw scores are not
  comparable: AA tops out ~60, BenchLM ~89, LLM Stats ratings ~-5–60).
- Weights: AA 45% / LLM Stats 30% / BenchLM 25%. BenchLM is a
  meta-aggregator (it ingests AA + LLM Stats-family data), so it is
  deliberately the smallest weight.
- Missing = null, never 0; weights renormalize over available sources.
  0 sources = Unranked — the model keeps its seed `intelligenceRank` and is
  never promoted above a scored model on quality grounds.
- Confidence: High = all 3 sources, or AA + LLM Stats; Medium = any other
  2-source case, or BenchLM Supported-only; Low = a single source, or
  BenchLM Estimated-only. Source data older than 30 days decays confidence
  one level. Same-family proxy: inherit the LOWEST scored sibling, marked
  proxy, Low confidence — never the best sibling.

**HARD RULE: the feed carries ONLY the aggregate rank in `intelligenceRank`.
Per-source AA / BenchLM / LLM Stats scores must NEVER enter the catalog
JSON.** `applyBenchmarkRanks` strips the feed-internal `benchmarks` field
before serving; the tests assert the served JSON contains no per-source
scores. The router's `CatalogModel` has no per-source fields at all.

Scored models also get their `sizeLabel` banded from their percentile in
the aggregate order (top 5% Frontier, 25% Large, 60% Medium, else Small —
`src/ranking.ts` `tierForRank`, ported from freellmapi): the router's
intelligence composite is tier-dominant (`tier*1000 - sqrt(rank)*31`), so a
label not derived from the same ordering would silently override the rank.
Unranked models keep their seed rank and label.

Ranking keys are env placeholders only (`LIBREPOOL_RANKING_AA_KEY`,
`LIBREPOOL_RANKING_BENCHLM_KEY`, `LIBREPOOL_RANKING_LLMSTATS_KEY` — free
tier; `LLM_STATS_API_KEY` from the repo-root `.env` is also accepted). The
fetch job (`node scripts/fetch-rankings.ts`, dry-run by default, `--apply`
to merge) fetches all three sources with budget enforcement (AA ≤100
req/day, BenchLM ≤250 reads/month, LLM Stats 7 of its 250/day org quota;
counters in git-ignored `catalog/data/catalog.ranking-budget.json`): AA
paginates the `/free` list, BenchLM paginates `surface=overall` at
limit=100 by offset (the live-proven shape from freellmapi's
`gen-intelligence.mjs`, incl. its canonical-slug join), and LLM Stats
TrueSkill rankings are fetched per category (general, reasoning, code,
math, knowledge, science, agents; a model's score is its mean
conservative_rating over the categories where it ranks top-50 — this
replaces LiveBench, which has no API). Source models match catalog
models by exact entries in `catalog/data/ranking-model-map.json` first,
then by the deterministic canonical-slug index built from the seed — no
fuzzy matching. Scores merge into the seed's per-model `benchmarks` +
`sourceDate` (feed-internal only; never served). No real key values exist
in this repo, and none may ever be committed. First live run should be a
dry-run.

## Daily rankings refresh (LaunchAgent)

`npm run dev:full` (macOS only) installs `~/Library/LaunchAgents/com.librepool.rankings-daily.plist`
if missing or changed — opt out with `LIBREPOOL_NO_DAILY_AGENT=1`. The agent runs
`scripts/daily-rankings.sh` daily at 04:17 (`RunAtLoad` catches up after the machine
was off): it runs `scripts/fetch-rankings.ts --apply`, which merges any changed
benchmark scores into the seed and bumps the seed `version` (so routers re-apply on
their next 12h poll). The running feed reloads the seed itself when the file changes
(`CatalogStore` mtime check), so no restart is needed. Log:
`catalog/data/daily-rankings.log`. To remove: `launchctl bootout gui/$UID/com.librepool.rankings-daily`
and delete the plist.

By default the job edits the seed in your checkout. With `LIBREPOOL_RANKINGS_PR=1` in
`catalog/.env` or the repo-root `.env` it opens a pull request instead and leaves your
checkout alone: it applies the scores to a temporary worktree of `origin/main`, force-pushes
the `catalog-rankings` branch and keeps one open PR up to date. It never merges, and skips
days when no score changed. The hosted feed reads its seed from `main`, so scores go live once
that PR is merged. It needs push access and a logged-in `gh`.

Note: `launchctl bootstrap` must run from a plain terminal —
it is blocked inside some supervised agent environments (dev:full warns instead of failing).

## License store (SQLite)

`src/license-store.ts`: `node:sqlite` database at `CATALOG_LICENSE_DB_PATH`
(default `catalog/data/licenses.db`). Schema: `licenses` (key hash PK,
plan, status, expiry, Stripe customer/subscription ids) + append-only
`license_events` audit table. Keys are stored ONLY as SHA-256 hashes, never
in plaintext. Key format: `lp_` + 32 random bytes (base64url). Annual only
— 1-year expiry, no lifetime plan. Full design + migration path:
`catalog/docs/license-store.md`. Legacy JSON stores migrate with
`node scripts/migrate-licenses.ts` (idempotent, never modifies the JSON
file — it stays as a backup).

## Stripe (real — checkout, webhook, portal, purchase email)

Stripe is wired via the `stripe` SDK (`src/stripe.ts`, `src/email.ts`,
`src/server.ts`). Env: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` ($19/yr
annual-only price — create it in the Stripe dashboard first; the service
verifies the price is $19 USD recurring yearly before creating a Checkout
Session), `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL` /
`STRIPE_CANCEL_URL` / `STRIPE_PORTAL_RETURN_URL`. Until they are set,
checkout/portal/webhook return a clear `stripe_not_configured` error
instead of pretending to work.

Checkout flow ($19/yr, annual only, no lifetime SKU):

1. Buyer completes Stripe Checkout for `STRIPE_PRICE_ID`
   (`POST /v1/checkout` → `{url, sessionId}`).
2. Stripe sends `checkout.session.completed` to `POST /v1/stripe/webhook`.
   The signature is verified with the SDK; the handler calls
   `LicenseStore.issue()` (idempotent per subscription id — a redelivery
   never issues a second key) and records the Stripe customer/subscription
   ids.
3. The issued license key is delivered to the buyer by purchase email
   (`src/email.ts`): transport `log` by default (dev only, prints to
   stdout) or `resend` (`EMAIL_TRANSPORT=resend`, `RESEND_API_KEY`,
   `EMAIL_FROM` — must be a verified sender). The key is shown exactly
   once. Known limitation: if the email send fails, the key cannot be
   re-sent (only its hash is stored) — the webhook returns 500
   `purchase_email_failed` so the failure is visible in Stripe, and the
   undelivered key must be replaced manually.
4. The buyer pastes the key into the router (`POST /api/premium/key`); the
   router validates it via `POST /v1/license/activate`, then gets the live
   tier from `GET /v1/latest` with `Authorization: Bearer <key>`.
5. Cancellations / card updates / invoices go through the Stripe Billing
   Portal: `POST /v1/portal {key}` creates a real portal session.
6. `customer.subscription.deleted` / `updated` webhooks flip the stored
   license status (canceled / expired); the router's next
   `POST /v1/license/check` reflects it. If one of these arrives while
   `checkout.session.completed` is still retrieving the subscription (no
   license row yet), the store persists the patch and applies it when the
   license is issued (#371). `invoice.payment_failed` is logged only —
   Stripe dunning owns recovery.

No live Stripe or Resend calls have been made (no keys, no account): the
flow is verified against fakes plus the real SDK's local signature
verification. A live test-mode end-to-end still needs Alex's keys and
dashboard setup.

## Catalog assembly & source of truth

The feed's source of truth is its **own seed data**
(`CATALOG_SEED_PATH`, default `data/seed-catalog.json`), populated by
scrapers + curation — NOT a single router's SQLite file. The seed is
development data (a handful of real-platform rows so a dev round-trip
applies cleanly); production seed data is a separate, later step.

`server/src/scripts/export-catalog.ts` is the bridge that builds a
compatible document from a router DB (all sections: chat models,
embeddings, transcription, video, search, decision, quirks). Known gaps in
that bridge, documented there:

- Chat-model `premiumSince` is not stored in the router DB — it comes from
  an optional `--premium-since` sidecar JSON map
  (`{"platform:model_id": "ISO date"}`); without it, chat models omit the
  field and the feed service must get entry dates from its own records.
- Media (image/audio) rows carry no `speedRank` / `sizeLabel` /
  `contextWindow` in the DB; they are emitted with those fields omitted
  (the router's media path never reads them) and `limits` all-null, which
  the router's shape check requires on every `models[]` entry.

## Scrapers (per-provider, live)

`src/scraper.ts` + `src/scrapers/` implement the per-provider scraper
pipeline (`catalog/docs/scrapers.md`): poll the provider's model list
(preferring an official model-list API), hash/diff change detection with
persisted per-platform state, verification before catalog entry, and
`catalog_version` + `effective_date` (`premiumSince`) stamping — a verified
addition enters the live tier immediately and the free tier 15 days later
via the snapshot rule. Verification levels are honest: `list-verified`
(the id is in the provider's live list) vs `serving-verified` (a real chat
call — needs a provider key, an operator step). All 26 seed platforms are
registered (4 concrete: AIHubMix, Nous, LLMTR, Airforce; 15 generic
OpenAI-compatible; 7 stubs with reasons).

Runner: `node scripts/run-scrapers.ts` (read-only by default; `--apply`
updates the seed with verified additions, `.bak` backup first).
Two real findings from the first live run (2026-11-08): robots.txt
disallows `/v1/` on AIHubMix, LLMTR, and Airforce, so those scrapers report
`skipped` by default — re-enabling needs a recorded operator decision;
and Mixlayer, Token Harbor, Zro, SenseNova, SimpleLLM (plus Arli) return
401 on keyless `/v1/models`, so their lists need a list key before they
can be polled.

## Environment variables

| Variable                          | Default                                 | Purpose                                                          |
| --------------------------------- | --------------------------------------- | ---------------------------------------------------------------- |
| `CATALOG_PORT`                    | `8080`                                  | Listen port                                                      |
| `CATALOG_HOST`                    | `127.0.0.1`                             | Bind host                                                        |
| `CATALOG_SIGNING_KEY_PATH`        | `./dev-keys/signing-private.pem`        | Ed25519 private key (dev)                                        |
| `CATALOG_SIGNING_PRIVATE_KEY_PEM` | —                                       | Inline private key PEM (production)                              |
| `CATALOG_SEED_PATH`               | `./data/seed-catalog.json`              | Seed catalog (source of truth)                                   |
| `CATALOG_LICENSE_DB_PATH`         | `./data/licenses.db`                    | License store (SQLite)                                           |
| `STRIPE_SECRET_KEY`               | —                                       | Stripe secret key                                                |
| `STRIPE_PRICE_ID`                 | —                                       | $19/yr annual price id (create in dashboard first)               |
| `STRIPE_WEBHOOK_SECRET`           | —                                       | Webhook signing secret for `POST /v1/stripe/webhook`             |
| `STRIPE_SUCCESS_URL`              | `https://librepool.com/premium/success` | Checkout success page                                            |
| `STRIPE_CANCEL_URL`               | `https://librepool.com/premium/cancel`  | Checkout cancel page                                             |
| `STRIPE_PORTAL_RETURN_URL`        | —                                       | Return URL after the Billing Portal                              |
| `STRIPE_PORTAL_URL`               | —                                       | Optional dev-only portal fallback                                |
| `EMAIL_TRANSPORT`                 | `log`                                   | Purchase email: `log` (dev, prints only) or `resend`             |
| `RESEND_API_KEY`                  | —                                       | Resend API key (when `EMAIL_TRANSPORT=resend`)                   |
| `EMAIL_FROM`                      | —                                       | Verified sender for purchase emails                              |
| `RESEND_API_URL`                  | `https://api.resend.com/emails`         | Email API endpoint override                                      |
| `EMAIL_REPLY_TO`                  | —                                       | Optional reply-to for purchase emails                            |
| `LIBREPOOL_RANKING_AA_KEY`        | —                                       | Artificial Analysis free key                                     |
| `LIBREPOOL_RANKING_BENCHLM_KEY`   | —                                       | BenchLM free key                                                 |
| `LIBREPOOL_RANKING_LLMSTATS_KEY`  | —                                       | LLM Stats API key (or `LLM_STATS_API_KEY` from repo-root `.env`) |

Router-side env (for the dev router pointing at this service):
`CATALOG_BASE_URL` (e.g. `http://127.0.0.1:8080`), `CATALOG_PUBKEY`
(override the pinned key when testing with a different keypair),
`PREMIUM_SITE_URL`, `CATALOG_SYNC_DISABLED=1` (until a feed exists).

## Run it locally

The one-command path from the repo root starts this feed, the router, and
the client together, with the router syncing the live tier from the repo
seed:

```bash
npm install      # once
npm run dev:full # catalog feed + router + client; Ctrl+C stops all three
```

`scripts/dev-full.mjs` generates a dev signing keypair in `catalog/dev-keys/`
if missing (never overwriting an existing pair), issues/persists a dev
license in `catalog/dev-keys/dev-license-key.txt` (0600) against the local
license DB, and passes the matching `CATALOG_BASE_URL` / `CATALOG_PUBKEY` /
declarative-config license to the router. All generated files are
gitignored. Plain `npm run dev` still works without the feed, on the
router's bundled baseline catalog.

To run just the feed service by hand:

```bash
cd catalog
cp .env.example .env   # no real secrets needed for dev
node src/index.ts      # listens on http://127.0.0.1:8080
```

Point a dev router at it:

```bash
CATALOG_BASE_URL=http://127.0.0.1:8080 npm run dev -w server
# Without a key the router syncs the monthly (15-day) snapshot; with a key
# issued by this service it syncs the live tier.
```

Issue a dev license key (plaintext is shown once — deliver it like a
purchase email would, then never store it again):

```bash
node -e "import('./src/license-store.ts').then(async ({LicenseStore}) => {
  const s = new LicenseStore('./data/licenses.db');
  console.log(s.issue().key);
})"
```

Then in the router: `POST /api/premium/key {key}` (or paste it on the
dashboard Premium page) and watch the next sync apply the live tier.

## Tests & typecheck

```bash
node --test src/*.test.ts        # 137 tests: signing, snapshot, ranking, licenses, HTTP, Stripe, email, scrapers, ranking-fetch
../node_modules/.bin/tsc --noEmit -p tsconfig.json   # uses the workspace TypeScript
```

## Formatting

`catalog/` is formatted with Prettier (2-space, single quotes; config in
`.prettierrc.json`). CI runs `npm run format:check`; format before opening a PR:

```bash
npm run format          # rewrite files in place
npm run format:check    # verify, no writes
```

## What remains (not done here)

- Live Stripe end-to-end: Stripe account + $19/yr price + webhook secret +
  Resend key + verified sender; run a test-mode Checkout → webhook →
  email delivery.
- First live ranking fetch with real AA/BenchLM keys (dry-run): the
  fetchers, pagination, and canonical join are ported from freellmapi's
  live-proven pipeline; the LLM Stats rankings fetcher is live-verified.
  AA/BenchLM keys have not yet run against real LibrePool keys.
- Production seed catalog data (the seed here is a small dev sample).
- Scraper operator decisions: robots.txt-disallowed hosts (AIHubMix,
  LLMTR, Airforce), list keys for the 401 providers, serving verification
  keys, and curation of `--apply` rows (see `catalog/docs/scrapers.md`).
