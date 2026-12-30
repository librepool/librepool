import { Router } from 'express';
import { parseRouteId } from '../lib/route-params.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { QUOTA_LABEL_MAX, sanitizeLabel } from '../lib/label.js';
import { getDb, setSetting } from '../db/index.js';
import { listUsableKeys } from '../services/key-counts.js';
import { decrypt, maskKey } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { deleteUnusedCustomEndpointKey } from '../lib/custom-provider-cleanup.js';
import { resolveCustomEndpointKey, customEndpointKeyIds } from '../services/custom-endpoint.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import {
  listEmbeddingModels,
  getDefaultFamily,
  repairDefaultEmbeddingFamily,
  probeEmbeddingDimensions,
  registerCustomEmbeddingModel,
  asEmbeddingInputType,
  EmbeddingsError,
  type EmbeddingModelRow,
} from '../services/embeddings.js';

export const embeddingsRouter = Router();

// Families with their provider chains, for the dashboard Embeddings tab.
embeddingsRouter.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const healthyKeys = listUsableKeys(db);
  const keyCountFor = (platform: string, modelId: string) => healthyKeys.filter(k =>
    k.platform === platform && scopeAllows(parseModelScope(k.model_scope_json), modelId),
  ).length;
  const customKeyCount = (keyId: number | null, modelId: string) => {
    if (keyId == null) return 0;
    const poolIds = customEndpointKeyIds(db, keyId);
    return healthyKeys.filter(k =>
      poolIds.has(k.id) && scopeAllows(parseModelScope(k.model_scope_json), modelId),
    ).length;
  };

  const byFamily = new Map<string, EmbeddingModelRow[]>();
  for (const row of listEmbeddingModels()) {
    const list = byFamily.get(row.family) ?? [];
    list.push(row);
    byFamily.set(row.family, list);
  }

  const defaultFamily = getDefaultFamily();
  res.json({
    defaultFamily,
    families: [...byFamily.entries()].map(([family, rows]) => ({
      family,
      dimensions: rows[0].dimensions,
      maxInputTokens: rows[0].max_input_tokens,
      isDefault: family === defaultFamily,
      providers: rows.map(r => ({
        id: r.id,
        platform: r.platform,
        modelId: r.model_id,
        displayName: r.display_name,
        priority: r.priority,
        enabled: r.enabled === 1,
        quotaLabel: r.quota_label,
        // Per-model windows (rpm/rpd/tpm/tpd). null = "no opinion": the row is
        // not throttled by that window, which is how every row behaved before
        // the columns existed, so an install that never configures one sees
        // exactly the same payload shape plus four nulls.
        rpmLimit: r.rpm_limit,
        rpdLimit: r.rpd_limit,
        tpmLimit: r.tpm_limit,
        tpdLimit: r.tpd_limit,
        keyCount: r.platform === 'custom'
          ? customKeyCount(r.key_id, r.model_id)
          : keyCountFor(r.platform, r.model_id),
        isCustom: r.platform === 'custom',
        // Only a custom endpoint carries an identity scope (#155); null for
        // catalog rows, matching the chat models endpoint.
        endpointScope: r.platform === 'custom' ? (r.endpoint_scope || null) : null,
        // Only a custom endpoint can carry one: it is the operator's choice,
        // made when the model was registered against an asymmetric provider.
        inputType: r.platform === 'custom' ? r.input_type : null,
      })),
    })),
  });
});

const customEmbeddingSchema = z.object({
  baseUrl: z.string().url('baseUrl must be a valid URL'),
  model: z.string().min(1),
  displayName: z.string().optional(),
  family: z.string().optional(),
  apiKey: z.string().optional(),
  label: z.string().optional(),
  quotaLabel: z.string().optional(),
  maxInputTokens: z.number().int().positive().optional(),
  // Asymmetric models (NVIDIA Nemotron 3.5) refuse a request without an
  // input_type, so the operator names the side here.
  //
  // Three states, because "the caller has no opinion" and "the caller says
  // send no input_type" are different answers:
  //   absent — no opinion: keep the input_type the model already has.
  //   null   — send no input_type: the endpoint is symmetric. Clears a
  //            stored value.
  //   a value — send that input_type.
  inputType: z.enum(['query', 'passage']).nullable().optional(),
  // Optional per-model windows, the same names/shape the chat custom-model
  // registration uses (routes/models.ts). Positive integers only: 0 would read
  // as "a limit of zero" (a permanently blocked row). Absent = keep stored
  // value, null = clear to unlimited, positive integer = set cap.
  rpmLimit: z.number().int().positive().nullable().optional(),
  rpdLimit: z.number().int().positive().nullable().optional(),
  tpmLimit: z.number().int().positive().nullable().optional(),
  tpdLimit: z.number().int().positive().nullable().optional(),
});

function decryptExistingKey(row: { encrypted_key: string; iv: string; auth_tag: string } | undefined): string | null {
  if (!row) return null;
  try {
    return decrypt(row.encrypted_key, row.iv, row.auth_tag);
  } catch {
    return null;
  }
}

embeddingsRouter.post('/custom', async (req: Request, res: Response) => {
  const parsed = customEmbeddingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }

  const db = getDb();
  const baseUrl = parsed.data.baseUrl.trim().replace(/\/+$/, '');
  const modelId = parsed.data.model.trim();
  if (!modelId) {
    res.status(400).json({ error: { message: 'model is required' } });
    return;
  }
  // Optional: NULL means "no opinion". A new model takes its id, and a model
  // already on record keeps the name it has instead of being reset by a submit
  // that simply left the field blank (#704).
  const submittedName = parsed.data.displayName?.trim() || null;
  const family = parsed.data.family?.trim() || modelId;
  const providedKey = parsed.data.apiKey?.trim() || undefined;
  const label = parsed.data.label?.trim() || undefined;
  const quotaLabel = sanitizeLabel(parsed.data.quotaLabel ?? '', QUOTA_LABEL_MAX) || 'custom endpoint';

  // Choose the credential to probe from the endpoint pool the same way routing
  // would: prefer enabled healthy/unknown rows, then enabled rows, then the
  // rest; skip undecryptable rows instead of falling back to 'no-key' while a
  // usable sibling exists (#272).
  const existingKeys = db.prepare(`
    SELECT id, encrypted_key, iv, auth_tag, proxy_encrypted, proxy_iv, proxy_auth_tag
      FROM api_keys
     WHERE platform = 'custom' AND base_url = ?
     ORDER BY CASE
       WHEN enabled = 1 AND status IN ('healthy', 'unknown') THEN 0
       WHEN enabled = 1 THEN 1
       ELSE 2
     END, id
  `).all(baseUrl) as Array<{
    id: number; encrypted_key: string; iv: string; auth_tag: string;
    proxy_encrypted: string | null; proxy_iv: string | null; proxy_auth_tag: string | null;
  }>;
  const probeCandidates: Array<{ id?: number; key: string; proxyUrl: string }> = [];
  if (providedKey) {
    // A submitted credential for an existing endpoint uses the endpoint's
    // stored proxy override as the representative route (#562).
    probeCandidates.push({ key: providedKey, proxyUrl: decryptProxyUrl(existingKeys[0]) });
  } else {
    for (const row of existingKeys) {
      const secret = decryptExistingKey(row);
      if (secret !== null) probeCandidates.push({ id: row.id, key: secret, proxyUrl: decryptProxyUrl(row) });
    }
    if (probeCandidates.length === 0) probeCandidates.push({ key: 'no-key', proxyUrl: '' });
  }

  // A model that is already on record keeps the input_type it has, for the
  // probe as well as for the stored row: the probe has to speak the same
  // contract the request path will speak, or an asymmetric endpoint (NVIDIA
  // Nemotron 3.5) answers it with 400 and a plain re-submit (a rename, a
  // family change) looks like a broken endpoint.
  const storedInputType = asEmbeddingInputType((db.prepare(`
    SELECT input_type
      FROM embedding_models
     WHERE platform = 'custom' AND model_id = ? AND endpoint_scope = ?
     LIMIT 1
  `).get(modelId, baseUrl) as { input_type: string | null } | undefined)?.input_type);
  // A named input_type is what the operator asked for; an explicit null means
  // "this endpoint is symmetric" and overrides what is on record; an absent
  // one means "no opinion" and keeps the stored value.
  const submittedInputType = parsed.data.inputType === undefined
    ? undefined
    : asEmbeddingInputType(parsed.data.inputType);
  const probeInputType = submittedInputType === undefined ? storedInputType : submittedInputType;

  let dimensions: number | null = null;
  let chosenProbeKeyId: number | undefined;
  let probeError: any;
  for (const candidate of probeCandidates) {
    try {
      dimensions = await probeEmbeddingDimensions(baseUrl, candidate.key, modelId, probeInputType, candidate.proxyUrl);
      chosenProbeKeyId = candidate.id;
      probeError = undefined;
      break;
    } catch (err) {
      // Keep the highest-priority candidate's failure so the operator debugs
      // the preferred credential, not a lower-priority sibling's last error.
      probeError ??= err;
    }
  }
  if (dimensions === null) {
    const err = probeError;
    const status = err instanceof EmbeddingsError ? err.status : 502;
    let message = `custom embedding probe failed: ${err?.message ?? 'unknown error'}`;
    // The upstream 400 that broke this feature in the first place is a
    // missing input_type, not a broken endpoint. Say so, instead of leaving
    // the operator to decode an upstream error body.
    if (!probeInputType && /input_type/i.test(err?.message ?? '')) {
      message += " (this model looks asymmetric — set its input type to 'query' or 'passage')";
    }
    res.status(status >= 400 && status < 600 ? status : 502).json({
      error: { message },
    });
    return;
  }

  const upsert = db.transaction(() => {
    // A new secret for a known endpoint is an ADDITIONAL credential, never a
    // replacement for the stored one (#619).
    // Pin the credential that succeeded the probe so the model binds to the
    // same row and unrelated siblings are not touched (#272).
    const { keyId, storedKey: storedKeyForMask } = resolveCustomEndpointKey(
      db, baseUrl, providedKey, label, providedKey ? undefined : chosenProbeKeyId,
    );
    const { modelDbId } = registerCustomEmbeddingModel(db, {
      keyId,
      modelId,
      displayName: submittedName,
      family,
      dimensions,
      maxInputTokens: parsed.data.maxInputTokens ?? null,
      quotaLabel,
      // Undefined keeps the stored input_type, null clears it, a value sets
      // it — the same three states the schema accepts.
      inputType: submittedInputType,
      rpmLimit: parsed.data.rpmLimit,
      rpdLimit: parsed.data.rpdLimit,
      tpmLimit: parsed.data.tpmLimit,
      tpdLimit: parsed.data.tpdLimit,
    });
    return { modelDbId, keyId, storedKeyForMask };
  });

  // A family-dimension conflict aborts the transaction, so a rejected submit
  // leaves no half-registered key row behind.
  let result: { modelDbId: number; keyId: number; storedKeyForMask: string };
  try {
    result = upsert();
  } catch (err: any) {
    if (err instanceof EmbeddingsError) {
      // `upstream_error`, never `authentication_error`: this status is relayed
      // from the operator's own endpoint, and a client that reads a bare 401 as
      // "session expired" would sign the operator out for testing a bad key.
      res.status(err.status).json({ error: { message: err.message, type: 'upstream_error' } });
      return;
    }
    throw err;
  }
  const stored = db.prepare(`
    SELECT display_name, input_type, endpoint_scope, rpm_limit, rpd_limit, tpm_limit, tpd_limit
      FROM embedding_models
     WHERE id = ?
  `).get(result.modelDbId) as {
    display_name: string;
    input_type: string | null;
    endpoint_scope: string;
    rpm_limit: number | null;
    rpd_limit: number | null;
    tpm_limit: number | null;
    tpd_limit: number | null;
  };
  res.status(201).json({
    success: true,
    keyId: result.keyId,
    modelDbId: result.modelDbId,
    platform: 'custom',
    baseUrl,
    endpointScope: stored.endpoint_scope,
    model: modelId,
    displayName: stored.display_name,
    family,
    dimensions,
    inputType: stored.input_type,
    // Echo what was actually stored, not what was submitted: a re-registration
    // that omitted the windows keeps the earlier values, and the dashboard
    // should be able to show that without a second GET.
    rpmLimit: stored.rpm_limit,
    rpdLimit: stored.rpd_limit,
    tpmLimit: stored.tpm_limit,
    tpdLimit: stored.tpd_limit,
    maskedKey: maskKey(result.storedKeyForMask),
  });
});

const updateSchema = z.object({
  defaultFamily: z.string().optional(),
  providers: z.array(z.object({
    id: z.number(),
    priority: z.number(),
    enabled: z.boolean(),
  })).optional(),
});

embeddingsRouter.put('/', (req: Request, res: Response) => {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid request body' } });
    return;
  }
  const db = getDb();

  if (parsed.data.defaultFamily) {
    const exists = db.prepare('SELECT 1 FROM embedding_models WHERE family = ?').get(parsed.data.defaultFamily);
    if (!exists) {
      res.status(400).json({ error: { message: `Unknown family '${parsed.data.defaultFamily}'` } });
      return;
    }
    setSetting('embeddings_default_family', parsed.data.defaultFamily);
  }

  if (parsed.data.providers) {
    const update = db.prepare('UPDATE embedding_models SET priority = ?, enabled = ? WHERE id = ?');
    const apply = db.transaction((rows: { id: number; priority: number; enabled: boolean }[]) => {
      for (const r of rows) update.run(r.priority, r.enabled ? 1 : 0, r.id);
    });
    apply(parsed.data.providers);
  }

  // Disabling or selecting a family with no enabled rows would leave `auto`
  // pointing at a family that cannot serve.
  repairDefaultEmbeddingFamily();

  res.json({ success: true });
});

embeddingsRouter.delete('/custom/:id', (req: Request, res: Response) => {
  const id = parseRouteId(req.params.id);
  if (id === null) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const db = getDb();
  const row = db.prepare("SELECT family, key_id FROM embedding_models WHERE id = ? AND platform = 'custom'").get(id) as { family: string; key_id: number | null } | undefined;
  if (!row) {
    res.status(404).json({ error: { message: `Unknown custom embedding model ${id}` } });
    return;
  }

  const remove = db.transaction(() => {
    db.prepare("DELETE FROM embedding_models WHERE id = ? AND platform = 'custom'").run(id);
    deleteUnusedCustomEndpointKey(db, row.key_id);
  });
  remove();
  repairDefaultEmbeddingFamily();
  res.json({ success: true });
});

// Per-family usage: requests today (most embedding quotas are daily/RPM) and
// tokens this calendar month, from the tagged request log.
//
// Deliberately no budget denominator. `models.monthly_token_budget` gives chat
// a real number to divide by; `embedding_models` only carries a free-text
// `quota_label` ("10K neurons/day (shared)", "$0.10/mo credits"), and there is
// no honest conversion from Cloudflare Neurons or dollar credits to tokens. So
// the summary reports what was actually spent and shows each provider's quota
// label verbatim, rather than inventing a ceiling to draw a percentage against.
embeddingsRouter.get('/usage', (_req: Request, res: Response) => {
  const db = getDb();
  const usage = db.prepare(`
    SELECT em.family,
           COALESCE(SUM(CASE WHEN r.created_at >= datetime('now', 'start of day') THEN 1 ELSE 0 END), 0) AS requests_today,
           COALESCE(SUM(CASE WHEN r.created_at >= datetime('now', 'start of month') THEN r.input_tokens ELSE 0 END), 0) AS tokens_month
    FROM embedding_models em
    LEFT JOIN requests r
      ON r.request_type = 'embedding'
     AND r.status = 'success'
     AND r.platform = em.platform
     AND r.model_id = em.model_id
     -- #619 + #155: a custom row belongs to its own endpoint. Each request is
     -- matched against the serving key's base_url (the same scope token stored
     -- on the row), so two endpoints sharing a model id never share counts.
     -- Catalog rows keep the platform+model join.
     AND (em.platform <> 'custom' OR em.endpoint_scope = COALESCE((
           SELECT RTRIM(TRIM(k.base_url), '/') FROM api_keys k
            WHERE k.id = r.key_id AND k.platform = 'custom'
         ), ''))
     AND r.created_at >= datetime('now', 'start of month')
    GROUP BY em.family
  `).all() as { family: string; requests_today: number; tokens_month: number }[];

  // One representative provider per family for the legend: the highest-priority
  // enabled row, so the label matches whoever actually serves the family first.
  const meta = db.prepare(`
    SELECT family, platform, quota_label
    FROM embedding_models
    WHERE enabled = 1
    ORDER BY priority ASC
  `).all() as { family: string; platform: string; quota_label: string | null }[];
  const metaByFamily = new Map<string, { platform: string; quota_label: string | null }>();
  for (const m of meta) if (!metaByFamily.has(m.family)) metaByFamily.set(m.family, m);

  const families = usage.map(u => ({
    family: u.family,
    requestsToday: u.requests_today,
    tokensMonth: u.tokens_month,
    platform: metaByFamily.get(u.family)?.platform ?? null,
    quotaLabel: metaByFamily.get(u.family)?.quota_label ?? null,
  }));

  res.json({
    families,
    totalTokensMonth: families.reduce((s, f) => s + f.tokensMonth, 0),
    totalRequestsToday: families.reduce((s, f) => s + f.requestsToday, 0),
  });
});
