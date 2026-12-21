import type { ChatCompletionChunk } from '@librepool/shared/types.js';
import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';
import { readCappedJsonOrNull } from '../lib/capped-body.js';

export const APINEX_BASE_URL = 'https://api.apinex.bond/v1';
const MAX_VALIDATION_BODY_BYTES = 16 * 1024;

const streamError = (message: string) => Object.assign(new Error(`APINex ${message}`), { status: 502 });

/** Free-category chat shares a weighted daily allowance with decisions.
 * Preserve free/ exactly; never retry a paid alias. Eligibility and model
 * rows belong exclusively in the signed, tier-selected catalog. */
export class ApinexProvider extends IdentityCheckedProvider {
  constructor() {
    super({ platform: 'apinex', name: 'APINex', baseUrl: APINEX_BASE_URL, validateUrl: `${APINEX_BASE_URL}/balance` }, 'require-identified');
  }

  protected override async validationResult(response: Response): Promise<KeyValidationResult> {
    if ([401, 403].includes(response.status)) return super.validationResult(response);
    if (!response.ok) throw providerHttpError(response, 'APINex key validation is temporarily inconclusive');
    const body = await readCappedJsonOrNull(response, MAX_VALIDATION_BODY_BYTES) as { object?: unknown; balance_usd?: unknown; error?: unknown } | null;
    if (body?.object !== 'balance' || body.error || typeof body.balance_usd !== 'number' || !Number.isFinite(body.balance_usd)) {
      throw Object.assign(new Error('APINex returned an invalid balance response'), { status: 502 });
    }
    // A zero-dollar wallet is valid: free-category calls use the daily pool.
    return true;
  }

  protected override inspectStreamChunk(chunk: ChatCompletionChunk): void {
    if ('error' in chunk || !Array.isArray(chunk.choices)) {
      throw streamError('returned an upstream stream error or malformed event');
    }
  }
}
