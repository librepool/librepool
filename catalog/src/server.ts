/**
 * HTTP service for the LibrePool catalog feed.
 *
 * Endpoints (the router's contract — see server/src/services/catalog-sync.ts):
 *   GET  /v1/latest[?since=<version>:<tier>] — signed catalog JSON; Bearer
 *        premium_license_key → tier 'live', otherwise tier 'monthly' (the
 *        15-day-old snapshot). ?since=<applied version:tier> → 304 when the
 *        served document matches; a legacy bare version always gets 200.
 *        Response carries x-catalog-signature (base64 Ed25519 over the exact
 *        response bytes).
 *   POST /v1/license/activate {key}    — {valid, plan, status, expiresAt, reason?}
 *   POST /v1/license/check (Bearer)    — LicenseStatus JSON.
 *   POST /v1/checkout [ {email?} ]     — {url, sessionId} Stripe Checkout
 *        Session for the $19/yr annual price (see stripe.ts).
 *   POST /v1/portal {key}              — {url} Stripe Billing Portal session
 *        for the key's stored customer (see stripe.ts).
 *   POST /v1/stripe/webhook            — Stripe webhook receiver (signature-
 *        verified; issues licenses, flips statuses — see stripe.ts).
 *   GET  /healthz                      — liveness only, no catalog data.
 *
 * Runtime dependencies: node:http + node:crypto, the Stripe SDK
 * (checkout/portal/webhook), and global fetch for the purchase email
 * (email.ts). Tests inject a fake Stripe client and a fake email sender
 * via FeedServiceDeps, so no test calls the live Stripe API.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { CatalogStore } from './catalog-store.ts';
import type { PurchaseEmailInput } from './email.ts';
import type { LicenseStore } from './license-store.ts';
import {
  createCheckoutSession,
  createPortalSession,
  createStripeClient,
  handleStripeWebhook,
  loadStripeConfig,
  PORTAL_NO_CUSTOMER,
  stripePortalConfigured,
  STRIPE_NOT_CONFIGURED,
  type StripeClient,
  type StripeConfig,
} from './stripe.ts';
import type { EmailConfig } from './email.ts';
import {
  clientAddress,
  TokenBucketLimiter,
  type RateLimitClass,
} from './rate-limit.ts';

export interface FeedServiceDeps {
  catalogStore: CatalogStore;
  licenseStore: LicenseStore;
  privateKey: crypto.KeyObject;
  stripeConfig?: StripeConfig;
  /** Injected Stripe client (tests). When omitted or null, a real client
   *  is built from STRIPE_SECRET_KEY; with no secret key there is no
   *  client and Stripe routes report not-configured. */
  stripeClient?: StripeClient | null;
  emailConfig?: EmailConfig;
  /** Injected purchase-email sender (tests); defaults to sendPurchaseEmail(). */
  emailSender?: (input: PurchaseEmailInput) => Promise<unknown>;
  /** Injected clock for rate limiting (tests); defaults to Date.now. */
  now?: () => number;
}

const RATE_LIMITED_ROUTES: Record<string, RateLimitClass> = {
  '/v1/checkout': 'checkout',
  '/v1/portal': 'portal',
  '/v1/license/activate': 'activate',
  '/v1/license/check': 'licenseCheck',
};

/** Hard ceiling on any request body the feed service will buffer. The largest
 *  legitimate body is a Stripe webhook (kilobytes); 1 MiB leaves headroom while
 *  bounding memory against a client that streams forever (#102). */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/** Bound slow/malformed HTTP clients in startFeedService (#102). */
export const FEED_HEADERS_TIMEOUT_MS = 10_000;
export const FEED_REQUEST_TIMEOUT_MS = 30_000;

export class RequestBodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number = MAX_REQUEST_BODY_BYTES) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = 'RequestBodyTooLargeError';
    this.limit = limit;
  }
}

function readBody(
  req: http.IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(new RequestBodyTooLargeError(maxBytes));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += bytes.byteLength;
      if (total > maxBytes) {
        fail(new RequestBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error): void => fail(err);
    const onAborted = (): void => fail(new Error('request aborted'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function jsonBody(raw: Buffer): Record<string, unknown> {
  if (raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function bearerKey(req: http.IncomingMessage): string | null {
  // RFC 7235 auth-scheme tokens are case-insensitive and allow any run of
  // whitespace before the credentials; clients/relays send `bearer` too (#642).
  const h = req.headers.authorization;
  const match = typeof h === 'string' ? /^Bearer[ \t]+(.+)$/i.exec(h) : null;
  const key = match?.[1]?.trim();
  return key ? key : null;
}

// /v1/latest answers differ by Authorization (live vs monthly tier), so a shared
// cache or CDN must never store or reuse them.
const NO_SHARED_CACHE = {
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
};

export function createFeedHandler(
  deps: FeedServiceDeps,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const { catalogStore, licenseStore, privateKey } = deps;
  const stripeConfig = deps.stripeConfig ?? loadStripeConfig();
  const stripeClient: StripeClient | null =
    deps.stripeClient ??
    (stripeConfig.secretKey
      ? createStripeClient(stripeConfig.secretKey)
      : null);
  const rateLimiter = new TokenBucketLimiter(undefined, deps.now ?? Date.now);

  return async (req, res) => {
    const sendJson = (
      status: number,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ): void => {
      const bytes = Buffer.from(JSON.stringify(body));
      res.writeHead(status, {
        'Content-Type': 'application/json',
        ...extraHeaders,
      });
      res.end(bytes);
    };

    let url: URL;
    try {
      url = new URL(
        req.url ?? '/',
        `http://${req.headers.host ?? 'localhost'}`,
      );
    } catch {
      sendJson(400, { error: 'bad_request' });
      return;
    }

    try {
      // Rate-limit the public POST route classes before reading their bodies
      // or touching Stripe/license lookups (#370). The Stripe webhook is
      // exempt: it is signature-verified and must not drop paid events.
      if (req.method === 'POST') {
        const routeClass = RATE_LIMITED_ROUTES[url.pathname];
        if (routeClass) {
          const decision = rateLimiter.check(routeClass, clientAddress(req));
          if (!decision.allowed) {
            sendJson(
              429,
              { error: 'rate_limited' },
              {
                'Retry-After': String(decision.retryAfterSeconds ?? 1),
              },
            );
            return;
          }
        }
      }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(200, { ok: true, version: catalogStore.version });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/latest') {
        const key = bearerKey(req);
        const live = key !== null && licenseStore.activate(key).valid;
        const tier = live ? 'live' : 'monthly';
        // Answer revalidation cheaply against the document that would be
        // served, before building or serializing it (#693). The token carries
        // the tier because both documents share the catalog version, so a
        // version-only token would hide license expiry/renewal (#147). A
        // legacy bare version never matches and gets a full 200.
        const since = url.searchParams.get('since');
        if (since && since === `${catalogStore.version}:${tier}`) {
          res.writeHead(304, NO_SHARED_CACHE);
          res.end();
          return;
        }
        const payload = live
          ? catalogStore.signedLivePayload(privateKey)
          : catalogStore.signedMonthlyPayload(privateKey);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-catalog-signature': payload.signature,
          ...NO_SHARED_CACHE,
        });
        res.end(payload.bytes);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/license/activate') {
        const body = jsonBody(await readBody(req));
        const key = typeof body.key === 'string' ? body.key : '';
        if (!key) {
          sendJson(400, {
            valid: false,
            plan: null,
            status: null,
            expiresAt: null,
            reason: 'missing_key',
          });
          return;
        }
        sendJson(200, licenseStore.activate(key));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/license/check') {
        const key = bearerKey(req);
        if (!key) {
          sendJson(401, {
            valid: false,
            plan: null,
            status: null,
            expiresAt: null,
            reason: 'missing_key',
            checkedAtMs: Date.now(),
          });
          return;
        }
        sendJson(200, licenseStore.check(key));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/checkout') {
        const body = jsonBody(await readBody(req));
        const email =
          typeof body.email === 'string' && body.email.length > 0
            ? body.email
            : undefined;
        const result = await createCheckoutSession(
          stripeClient,
          stripeConfig,
          email ? { email } : undefined,
        );
        sendJson(result.status, result.body);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/portal') {
        const body = jsonBody(await readBody(req));
        const key = typeof body.key === 'string' ? body.key : '';
        // A lapsed customer still needs the portal to update their card or
        // resubscribe, so check that the key exists, not that it is valid.
        // Deliberate, documented tradeoff (key-existence oracle): a known
        // lapsed key gets a portal/501 while an unknown key gets 400, so a
        // caller can tell the two apart. A key is 32 random bytes (base64url),
        // so enumeration is not practical, and the customer must be able to
        // reach billing at all.
        if (!key || !licenseStore.find(key)) {
          sendJson(400, { error: 'That key is not active.' });
          return;
        }
        if (stripePortalConfigured(stripeConfig)) {
          const result = await createPortalSession(
            stripeClient,
            licenseStore,
            key,
            stripeConfig,
          );
          if (
            result.status === 501 &&
            (result.body as { error?: unknown }).error === PORTAL_NO_CUSTOMER &&
            stripeConfig.portalUrl
          ) {
            // Dev-only fallback: the key was not issued through checkout,
            // so it has no Stripe customer id to open a portal for.
            sendJson(200, { url: stripeConfig.portalUrl });
            return;
          }
          sendJson(result.status, result.body);
          return;
        }
        if (stripeConfig.portalUrl) {
          sendJson(200, { url: stripeConfig.portalUrl });
          return;
        }
        sendJson(501, {
          error: 'billing_portal_not_configured',
          detail:
            'Stripe Billing Portal is not wired yet. ' +
            (STRIPE_NOT_CONFIGURED.detail ?? ''),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/stripe/webhook') {
        const raw = await readBody(req);
        const sig =
          typeof req.headers['stripe-signature'] === 'string'
            ? req.headers['stripe-signature']
            : null;
        const result = await handleStripeWebhook(
          raw,
          sig,
          licenseStore,
          stripeConfig,
          {
            client: stripeClient,
            emailConfig: deps.emailConfig,
            sendEmail: deps.emailSender,
          },
        );
        sendJson(result.status, result.body);
        return;
      }

      sendJson(404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        // readBody already detached its listeners: discard the remainder
        // instead of buffering it, answer 413, then close once the client has
        // finished sending (or after a short grace period) so an early close
        // does not turn into a TCP reset that loses the response.
        req.resume();
        sendJson(413, { error: 'payload_too_large' });
        const close = (): void => {
          clearTimeout(timer);
          req.destroy();
        };
        const timer = setTimeout(close, 250);
        req.once('end', () => {
          clearTimeout(timer);
          if (res.writableFinished) req.destroy();
          else res.once('finish', () => req.destroy());
        });
        return;
      }
      console.error(
        `[catalog] ${req.method} ${url.pathname}:`,
        err instanceof Error ? err.message : err,
      );
      if (!res.headersSent) sendJson(500, { error: 'internal_error' });
      else res.end();
    }
  };
}

export function startFeedService(
  deps: FeedServiceDeps,
  port: number,
  host: string,
): http.Server {
  const handler = createFeedHandler(deps);
  // The handler is async and Node ignores a RequestListener's returned promise;
  // catch at the createServer boundary so a future throw outside a route's try
  // answers 500 (when possible) instead of becoming an unhandled rejection that
  // exits the process.
  const server = http.createServer((req, res) => {
    void Promise.resolve()
      .then(() => handler(req, res))
      .catch((err: unknown) => {
        console.error(
          `[catalog] unhandled ${req.method ?? 'REQUEST'} error:`,
          err instanceof Error ? err.message : err,
        );
        if (!res.headersSent) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'internal_error' }));
          } catch {
            res.destroy();
          }
        } else if (!res.writableEnded) {
          res.end();
        }
      });
  });
  server.headersTimeout = FEED_HEADERS_TIMEOUT_MS;
  server.requestTimeout = FEED_REQUEST_TIMEOUT_MS;
  server.listen(port, host, () => {
    console.log(
      `[catalog] LibrePool feed service listening on http://${host}:${port} (catalog v${deps.catalogStore.version})`,
    );
  });
  return server;
}
