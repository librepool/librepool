import { providerHttpError, type KeyValidationResult } from './base.js';
import { IdentityCheckedProvider } from './identity-checked.js';

export class ClodProvider extends IdentityCheckedProvider {
  protected override async validationResult(response: Response): Promise<KeyValidationResult> {
    if (!response.ok && ![401, 403].includes(response.status)) {
      throw providerHttpError(response, 'CLōD key validation is temporarily inconclusive');
    }
    return super.validationResult(response);
  }

  constructor() {
    // Same Cloudflare challenge as Septor for tool User-Agents from datacenter
    // IPs (#1298); a product UA gets the real 401/200 answer.
    super({
      platform: 'clod', name: 'CLōD', baseUrl: 'https://api.clod.io/v1',
      extraHeaders: { 'User-Agent': 'LibrePool/1.0' },
    }, 'every-chunk');
  }

  protected override accepts(requested: string, returned: string | undefined): boolean {
    // CLōD accepts friendly names including spaces, then reports the upstream
    // namespaced ID. Compare their significant characters, not a hardcoded
    // roster. Never accept the observed Llama/Trinity -> Gemma substitution.
    const normalize = (id: string) => id.split('/').at(-1)!.toLowerCase().replace(/[\s._-]/g, '');
    return typeof returned === 'string' && returned.length > 0 && normalize(requested) === normalize(returned);
  }
}
