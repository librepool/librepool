import { Router } from 'express';
import type { Request, Response } from 'express';
import { getSetting, getDb } from '../db/index.js';
import { maskKey } from '../lib/crypto.js';
import {
  CatalogBodyError,
  SETTING_LICENSE_KEY,
  SETTING_LICENSE_STATUS,
  catalogBaseUrl,
  catalogFetch,
  getCachedLicenseStatus,
  getSyncState,
  readLicenseResponseJson,
  refreshLicenseStatus,
  storeActivatedLicense,
  syncCatalog,
  validateLicenseKey,
} from '../services/catalog-sync.js';

export const premiumRouter = Router();

function statusPayload() {
  const key = getSetting(SETTING_LICENSE_KEY);
  return {
    hasKey: Boolean(key),
    maskedKey: key ? maskKey(key) : null,
    license: getCachedLicenseStatus(),
    catalog: getSyncState(),
    // Where "Go Premium" / "recover key" links point. Overridable for forks.
    // Placeholder until the LibrePool site exists.
    siteUrl: (process.env.PREMIUM_SITE_URL ?? 'https://librepool.com').replace(/\/$/, ''),
  };
}

/** GET /api/premium — everything the Premium page renders. */
premiumRouter.get('/', (_req: Request, res: Response) => {
  res.json(statusPayload());
});

/**
 * POST /api/premium/key { key } — activate a license key.
 * Validates against the catalog service first; only a key the service accepts
 * is stored. A live-tier sync is kicked off right away so the upgrade is
 * visible within seconds, not at the next 12h poll.
 */
premiumRouter.post('/key', async (req: Request, res: Response) => {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (key.length < 8) {
    res.status(400).json({ error: 'Enter the license key from your purchase email.' });
    return;
  }

  const result = await validateLicenseKey(key, 15000);
  if (!result) {
    res.status(502).json({ error: 'Could not reach the license service. Check your connection and try again.' });
    return;
  }

  if (!result.valid) {
    const reasons: Record<string, string> = {
      unknown_key: 'That key was not recognized. Check for typos, or use key recovery on the website.',
      expired: 'That key has expired. Renew on the website to keep the live catalog.',
      canceled: 'That subscription was canceled. Re-subscribe on the website to reactivate.',
      refunded: 'That purchase was refunded, so the key is no longer active.',
    };
    res.status(400).json({ error: reasons[result.reason ?? ''] ?? 'That key is not active.' });
    return;
  }

  await storeActivatedLicense(key, result);
  const sync = await syncCatalog(true);
  res.json({ ...statusPayload(), sync });
});

/** DELETE /api/premium/key — deactivate locally (the purchase itself is untouched). */
premiumRouter.delete('/key', async (_req: Request, res: Response) => {
  const db = getDb();
  db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(SETTING_LICENSE_KEY, SETTING_LICENSE_STATUS);
  // Drop back to the free tier in the background; failure just means the next
  // scheduled poll handles it.
  void syncCatalog(true).catch((err) => {
    console.warn(`[premium] background catalog sync failed: ${err instanceof Error ? err.message : err}`);
  });
  res.json(statusPayload());
});

/** POST /api/premium/sync — manual "check for updates now". */
premiumRouter.post('/sync', async (_req: Request, res: Response) => {
  await refreshLicenseStatus();
  const sync = await syncCatalog(true);
  res.json({ ...statusPayload(), sync });
});

/**
 * POST /api/premium/portal — Stripe Billing Portal session for the stored key.
 * This is how an annual subscriber cancels, updates a card, or pulls invoices,
 * entirely self-serve.
 */
premiumRouter.post('/portal', async (_req: Request, res: Response) => {
  const key = getSetting(SETTING_LICENSE_KEY);
  if (!key) {
    res.status(400).json({ error: 'No license key configured.' });
    return;
  }
  try {
    const r = await catalogFetch(`${catalogBaseUrl()}/v1/portal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(15000),
    });
    let body: { url?: string; error?: string };
    try {
      const parsed = await readLicenseResponseJson<{ url?: string; error?: string } | null>(r, 'billing portal');
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      if (err instanceof CatalogBodyError) {
        console.warn(`[premium] ${err.message}`);
        res.status(502).json({
          error: err.kind === 'too_large'
            ? 'The billing service returned a response that was too large. Try again shortly.'
            : 'The billing service returned a non-JSON response. Try again shortly.',
        });
        return;
      }
      throw err;
    }
    if (!r.ok || !body.url) {
      res.status(502).json({ error: body.error ?? 'Could not open the billing portal.' });
      return;
    }
    res.json({ url: body.url });
  } catch {
    res.status(502).json({ error: 'Could not reach the billing service. Try again shortly.' });
  }
});
