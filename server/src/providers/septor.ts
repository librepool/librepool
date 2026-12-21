import { IdentityCheckedProvider } from './identity-checked.js';

export class SeptorProvider extends IdentityCheckedProvider {
  constructor() {
    // /models rejects missing and invalid credentials (401), unlike Router9.
    // Cloudflare in front challenges tool User-Agents (Node's default "node",
    // curl) from datacenter IPs with a 403 HTML page, which read as a bad key
    // on self-hosted VPS installs (#1298). A product UA passes.
    super({
      platform: 'septor', name: 'Septor Labs', baseUrl: 'https://api.septorlabs.com/v1',
      extraHeaders: { 'User-Agent': 'LibrePool/1.0' },
    }, 'every-chunk');
  }

  protected override accepts(requested: string, returned: string | undefined): boolean {
    // Explicit auto routing may choose a model; a named model may not silently
    // substitute another one. Live Sep 10 probes returned MiniMax M2.5 for
    // eleven unrelated free IDs. Keep those routes out of the catalog and fail
    // over if a previously working named route starts doing the same.
    return requested === 'auto' || returned === requested;
  }
}
