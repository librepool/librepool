import type { KeyValidationResult, ProviderFetchOptions } from './base.js';
import { providerRequestError } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';

export const FREEINFERENCE_BASE_URL = 'https://freeinference.org/v1';
const TESTED_CHAT_MODELS = new Set(['qwen3.6-35b', 'deepseek-v4-flash']);

/** Research service: prompts/responses are logged. Account access varies and
 * chat/embeddings share a daily quota, reset at 00:00 UTC. No model seeds:
 * only the signed catalog may deliver rows through the existing tier gate.
 * Docs: https://doc.freeinference.org/models and /agents */
export class FreeInferenceProvider extends IdentityCheckedProvider {
  constructor() {
    super({ platform: 'freeinference', name: 'FreeInference', baseUrl: FREEINFERENCE_BASE_URL }, 'require-identified');
  }

  override get supportsKeyValidation(): boolean { return false; }

  override async validateKey(apiKey: string): Promise<KeyValidationResult> {
    if (!apiKey.trim()) return { valid: false, error: 'FreeInference API key is required' };
    // Live-verified 2026-11-04: /models returns 200 for missing AND bogus keys.
    // Never label these keys healthy or repeatedly spend inference to probe.
    throw new Error('FreeInference has no verified credential-validation endpoint; validity is determined by real requests');
  }

  protected override assertKey(apiKey: string): void {
    if (!apiKey.trim() || apiKey === 'no-key') throw Object.assign(new Error('FreeInference API key is required'), { status: 401 });
  }

  protected override assertServable(modelId: string): void {
    if (!TESTED_CHAT_MODELS.has(modelId)) throw providerRequestError('FreeInference chat supports only tested free chat routes', 'model');
  }

  protected override fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, fetchOpts?: ProviderFetchOptions): Promise<Response> {
    // Match the tested non-streaming wire shape without changing other providers.
    if (url === `${FREEINFERENCE_BASE_URL}/chat/completions` && typeof init.body === 'string') {
      const body = JSON.parse(init.body);
      init = { ...init, body: JSON.stringify({ stream: false, ...body }) };
    }
    return super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, fetchOpts);
  }
}
