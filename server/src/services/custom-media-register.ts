import type { Db } from '../db/types.js';
import { customEndpointKeyIds } from './custom-endpoint.js';
import { endpointScopeOfKey } from '../lib/endpoint-scope.js';
import { QUOTA_LABEL_MAX, sanitizeLabel, sanitizeNullableLabel } from '../lib/label.js';
import { forgetVerifiedDecisionConfigsForKeyModel } from './decision.js';

// ── Shared custom MEDIA-model registration (#1051) ───────────────────────────
//
// POST /api/media/custom and the classified branch of POST /api/keys/custom
// register image/audio/transcription models against a user's own endpoint
// through the SAME upsert, exactly like custom-model-register.ts does for chat
// models. This used to live inline in routes/media.ts.

// 'search' registers a custom web search relay speaking Tavily's wire shape at
// POST {base_url}/search (#1174); services/search.ts routes it first.
// 'decision' registers a custom decision endpoint speaking the proposed
// generic contract at POST {base_url}/decide (#1777), or System One at
// POST {base_url}/systemone (#2148); services/decision.ts routes it.
export type CustomMediaModality = 'image' | 'audio' | 'transcription' | 'search' | 'decision';

export interface CustomMediaEntry {
  modelId: string;
  displayName: string | null;
  modality: CustomMediaModality;
  quotaLabel?: string;
  /** Decision rows only (#2148). Undefined keeps a stored format; a new row
   *  without one is 'decide' (stored NULL, read as 'decide'). */
  decisionFormat?: 'decide' | 'systemone';
}

export interface RegisteredCustomMediaModel {
  modelDbId: number;
  model: string;
  modality: CustomMediaModality;
  created: boolean;
}

/**
 * Upsert one media model row against an ALREADY-resolved endpoint key, inside
 * the caller's transaction. A model already on this endpoint keeps its key;
 * the same model on another endpoint gets a separate row.
 */
export function registerCustomMediaModel(
  db: Db,
  keyId: number,
  entry: CustomMediaEntry,
): RegisteredCustomMediaModel {
  const endpointKeyIds = customEndpointKeyIds(db, keyId);
  const endpointScope = endpointScopeOfKey(db, keyId);
  const modelId = entry.modelId;
  const displayName = sanitizeNullableLabel(entry.displayName);
  const quotaLabel = sanitizeLabel(entry.quotaLabel ?? '', QUOTA_LABEL_MAX) || 'custom endpoint';
  const isDecision = entry.modality === 'decision';
  const decisionFormat = isDecision ? entry.decisionFormat ?? null : null;

  const existingModel = db.prepare(`
    SELECT id, modality, priority, key_id, decision_format
      FROM media_models
     WHERE platform = 'custom' AND model_id = ? AND endpoint_scope = ?
     LIMIT 1
  `).get(modelId, endpointScope) as { id: number; modality: string; priority: number; key_id: number | null; decision_format: string | null } | undefined;
  const bindKeyId = existingModel?.key_id != null && endpointKeyIds.has(existingModel.key_id)
    ? existingModel.key_id
    : keyId;
  const priority = existingModel && existingModel.modality === entry.modality
    ? existingModel.priority
    : (db.prepare('SELECT COALESCE(MAX(priority), 0) AS maxPriority FROM media_models WHERE modality = ?')
      .get(entry.modality) as { maxPriority: number }).maxPriority + 1;

  if (existingModel) {
    db.prepare(`
      UPDATE media_models
         SET display_name = COALESCE(?, display_name),
             modality = ?,
             priority = ?,
             enabled = 1,
             quota_label = ?,
             key_id = ?,
             source = 'user',
             decision_format = CASE WHEN ? = 1 THEN COALESCE(?, decision_format) ELSE NULL END
       WHERE id = ?
    `).run(displayName, entry.modality, priority, quotaLabel, bindKeyId, isDecision ? 1 : 0, decisionFormat, existingModel.id);
    // #134: a changed format (or leaving the decision modality) is a new
    // configuration and must be probed again instead of reusing the old verdict.
    const formatOf = (raw: string | null | undefined) => raw === 'systemone' ? 'systemone' : 'decide';
    const leavingDecision = existingModel.modality === 'decision' && !isDecision;
    const formatChanged = isDecision && formatOf(decisionFormat ?? existingModel.decision_format) !== formatOf(existingModel.decision_format);
    if (leavingDecision || formatChanged) {
      if (existingModel.key_id != null) forgetVerifiedDecisionConfigsForKeyModel(existingModel.key_id, modelId);
      forgetVerifiedDecisionConfigsForKeyModel(bindKeyId, modelId);
    }
    return { modelDbId: existingModel.id, model: modelId, modality: entry.modality, created: false };
  }

  const model = db.prepare(`
    INSERT INTO media_models
      (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope, source, decision_format)
    VALUES ('custom', ?, ?, ?, ?, 1, ?, ?, ?, 'user', ?)
  `).run(modelId, displayName ?? modelId, entry.modality, priority, quotaLabel, bindKeyId, endpointScope, decisionFormat);
  return { modelDbId: Number(model.lastInsertRowid), model: modelId, modality: entry.modality, created: true };
}
