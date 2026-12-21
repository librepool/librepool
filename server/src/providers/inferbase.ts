import type { ChatCompletionChunk } from '@librepool/shared/types.js';
import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';
import { readCappedJsonOrNull } from '../lib/capped-body.js';

export const INFERBASE_BASE_URL = 'https://api.inferbase.ai/v1';
const MAX_VALIDATION_BODY_BYTES = 16 * 1024;

const streamError = (message: string) => Object.assign(new Error(`Inferbase ${message}`), { status: 502 });

/** Free managed chat shares monthly request and daily usage allowances.
 * Model rows remain exclusively in the signed, tier-gated catalog. */
export class InferbaseProvider extends IdentityCheckedProvider {
  constructor() {
    super({
      platform: 'inferbase', name: 'Inferbase', baseUrl: INFERBASE_BASE_URL,
      // /models is public. Read authenticated credits instead; a $0 balance
      // is valid on Free and must not disable the key.
      validateUrl: 'https://api.inferbase.ai/api/v1/inference/credits',
    }, 'require-identified');
  }

  protected override async validationResult(response: Response): Promise<KeyValidationResult> {
    if ([401, 403].includes(response.status)) return super.validationResult(response);
    if (!response.ok) throw providerHttpError(response, 'Inferbase key validation is temporarily inconclusive');
    const body = await readCappedJsonOrNull(response, MAX_VALIDATION_BODY_BYTES) as { balance_micros?: unknown } | null;
    if (typeof body?.balance_micros !== 'number' || !Number.isFinite(body.balance_micros)) {
      throw Object.assign(new Error('Inferbase returned an invalid credits response'), { status: 502 });
    }
    return true;
  }

  protected override accepts(requested: string, returned: string | undefined): boolean {
    // `auto` is the vendor's router, not a model: the upstream answers with
    // whichever model it picked per request, so a different returned id is the
    // product working, not a substitution (same pattern as llmkiwi.ts).
    if (requested === 'auto') return true;
    // Pin explicit catalog IDs, including :fp8/:turbo variants. Never silently
    // accept an auto-routed substitute as the requested model.
    return super.accepts(requested, returned);
  }

  protected override inspectStreamChunk(chunk: ChatCompletionChunk): void {
    // Inference failures may arrive as HTTP 200 SSE error events, including
    // after a valid role chunk. Never forward these as successful completions.
    if ('error' in chunk) throw streamError('returned an upstream stream error or malformed event');
    if (isReceipt(chunk)) return;
    if (!Array.isArray(chunk.choices)) throw streamError('returned a malformed stream event');
  }

  protected override filterStreamChunk(chunk: ChatCompletionChunk): boolean {
    // Inferbase interleaves routing and billing receipts with OpenAI chunks.
    // Validate their attribution but keep these provider-only frames out of
    // the client stream. The standard usage-only chunk is preserved.
    return !isReceipt(chunk);
  }
}

function isReceipt(chunk: ChatCompletionChunk): boolean {
  return ['routing', 'usage'].includes((chunk as { object?: string }).object ?? '');
}
