# PR description

## What was wrong

`callProvider` in `server/src/services/moderation.ts:220-223` only checked that `json.results` is an array. When a provider (or a misbehaving OpenRouter-routed model) returned a single-element `results` array for two upstream inputs, the gateway answered `200` with that one-element array. The route at `server/src/routes/moderation.ts:53-57` returned `upstream.results` verbatim, so the client aligned by position and attributed that verdict to the **first** input while silently losing the verdict for the **second**. This is the same misalignment class the embeddings path validates against (`out.vectors.length !== inputs.length` → 502).

## What I changed

- **`server/src/services/moderation.ts`** — in `callProvider`, require one result per input, in order:
  ```ts
  if (!json.results || !Array.isArray(json.results) || json.results.length !== inputs.length) {
    throw new ModerationError('upstream returned malformed moderation response', 502);
  }
  ```
- **`server/src/__tests__/routes/moderation.test.ts`** — added two regression tests:
  - `rejects a misaligned results count and fails over to the next provider (#1072)`: two platforms, one returning `{results: [{flagged: false}]}` for two inputs; expects `status 200`, `calls ['openai','openrouter']`, `body._provider 'openrouter'`, `body.results` length 2.
  - `returns 502 when the only provider returns a results count that differs from the inputs (#1072)`: one platform returning `{results: [{flagged: false}]}` for two inputs; expects `status 502` and a malformed-response error.

## Test results

- New tests fail without the fix (verified by stashing the change and running them).
- After the fix: `npx vitest run src/__tests__/routes/moderation.test.ts` → 27 passed.
- Linter: `npx eslint server/src/services/moderation.ts server/src/__tests__/routes/moderation.test.ts` → exit 0 (no output).
- TypeScript: `npx tsc --noEmit -p .` → exit 0.

## Commit

```
git add server/src/services/moderation.ts server/src/__tests__/routes/moderation.test.ts
git commit -m "fix(moderation): reject misaligned results counts with 502 (#1072)"
```

Commit hash on detached HEAD: `21bb427d`. No push; changes left in working tree committed locally.
