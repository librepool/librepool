import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';

export const BLAZE_BASE_URL = 'https://api.blazeapi.org/paid/v1';

export class BlazeProvider extends IdentityCheckedProvider {
  protected override async validationResult(response: Response): Promise<KeyValidationResult> {
    if (!response.ok && ![401, 403].includes(response.status)) {
      throw providerHttpError(response, 'BlazeAPI key validation is temporarily inconclusive');
    }
    return super.validationResult(response);
  }

  constructor() {
    // Despite its name, /paid/v1 is also the documented Free-plan endpoint.
    // Named catalog routes only: no fallback to a paid or automatic route.
    super({ platform: 'blaze', name: 'BlazeAPI', baseUrl: BLAZE_BASE_URL,
      validateUrl: 'https://api.blazeapi.org/paid/v1/usage' }, 'every-chunk');
  }

  protected override assertServable(modelId: string): void {
    if (modelId === 'free/hunyuan-mt-7b') throw new Error('Use the translation endpoint for this model');
  }
}
