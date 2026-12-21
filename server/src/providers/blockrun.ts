import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';

export const BLOCKRUN_BASE_URL = 'https://api.blockrun.ai/v1';

/** API-key gateway, NOT the separate wallet/x402 endpoint. Only tested $0
 * routes enter the signed catalog; the public roster also includes paid IDs. */
export class BlockRunProvider extends IdentityCheckedProvider {
  constructor() {
    super({ platform: 'blockrun', name: 'BlockRun', baseUrl: BLOCKRUN_BASE_URL,
      validateUrl: `${BLOCKRUN_BASE_URL}/account` }, 'every-chunk');
  }

  protected override async validationResult(response: Response): Promise<KeyValidationResult> {
    if (!response.ok && ![401, 403].includes(response.status)) {
      throw providerHttpError(response, 'BlockRun key validation is temporarily inconclusive');
    }
    return super.validationResult(response);
  }
}
