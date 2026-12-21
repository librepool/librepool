import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';
import { recordQuotaObservationsFromResponse, type QuotaObservationContext } from '../services/provider-quota.js';

export const LLMKIWI_BASE_URL = 'https://api.llm.kiwi/v1';

/** The free plan serves `auto` and `hrllm` only (llm.kiwi/pricing and
 * docs.llm.kiwi/models, read 2026-12-13; upstream saw 403
 * pro_model_access_denied for other ids on 2026-11-23). GET /v1/models lists
 * more than the plan serves, so it is not the roster. `auto` is a router: the
 * upstream may answer with a different underlying model id, so the identity
 * check is skipped for it. */
export const LLMKIWI_FREE_MODELS = ['auto', 'hrllm'] as const;
const FREE_MODELS = new Set<string>(LLMKIWI_FREE_MODELS);

function requireFree(modelId: string): void {
  if (!FREE_MODELS.has(modelId)) {
    throw Object.assign(new Error('LLM.kiwi free tier serves only `auto` and `hrllm`'), { status: 400 });
  }
}

/** https://docs.llm.kiwi — OpenAI-compatible chat API. Free plan is €0, no
 * card (Google/GitHub OAuth sign-in, 3 active keys); no numeric quota is
 * published anywhere in the official docs, so there is no token figure to add
 * to the floor — a rate-limited uncapped lane, never summed. Keys begin
 * `sk_kiwi_` (official quickstart). GET /v1/models is public and succeeds
 * without a key, so it cannot validate one: validateKey sends a minimal chat
 * call (model `auto`, max_tokens 1), the only validation path the provider
 * offers. Tool calling is not documented — do not assume it. Catalog-only: no
 * bundled rows or automatic discovery that bypasses tiers. */
export class LlmkiwiProvider extends IdentityCheckedProvider {
  constructor() {
    super({ platform: 'llmkiwi', name: 'LLM.kiwi', baseUrl: LLMKIWI_BASE_URL }, 'skip-unnamed');
  }

  override async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    // No dedicated validation endpoint; GET /v1/models answers without a key.
    // A minimal chat call is the only check: 200 = valid (costs 1 request),
    // 401 invalid_api_key = invalid. Anything else is inconclusive.
    const res = await this.fetchWithTimeout(`${LLMKIWI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'key validation' }], max_tokens: 1, stream: false }),
    }, providerTimeoutMs(this.platform, 30_000), { timeoutBounds: 'request' });
    recordQuotaObservationsFromResponse(res, { ...quotaContext, platform: this.platform, endpoint: 'key-validation' });
    if (res.status === 200) return true;
    if (res.status === 401 || res.status === 403) return this.validationResult(res);
    throw providerHttpError(res, 'LLM.kiwi key validation is temporarily inconclusive');
  }

  protected override assertServable(modelId: string): void {
    requireFree(modelId);
  }

  protected override accepts(requested: string, returned: string | undefined): boolean {
    // `auto` routes to whichever model the gateway picks per request; a
    // different returned id is the product working, not a substitution.
    return requested === 'auto' || returned === requested;
  }
}
