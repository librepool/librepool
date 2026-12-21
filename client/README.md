# LibrePool dashboard

React + TypeScript + Vite dashboard for LibrePool. The dev server proxies `/api`
and `/v1` to the server on `PORT` (default `3001`).

## Development

From the repo root:

```bash
npm install
npm run dev             # server on :3001, dashboard on :5173
```

To run only the dashboard, start the server separately and use:

```bash
npm run dev -w client
```

## Tests and lint

From the repo root:

```bash
npm test -w client                                   # vitest run + i18n check
npm test -w client -- src/pages/KeysPage.add-link.test.tsx # one test file
npm run lint -w client
npm run build -w client
```

## Internationalization

The UI ships 60 locales under `src/i18n/locales/`. `en.json` is the source of
truth and every other locale must mirror its keys and `{placeholder}` names.
Never add or remove a key in one locale on its own.

Before opening a PR, run the validator from `client/`:

```bash
npm run check:i18n
```

See [docs/TRANSLATION.md](../docs/TRANSLATION.md) for the full rules and the
settled terminology.
