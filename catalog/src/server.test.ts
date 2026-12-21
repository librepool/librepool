import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CatalogStore } from './catalog-store.ts';
import type { PurchaseEmailInput } from './email.ts';
import type { LicenseRecord } from './license-store.ts';
import { LicenseStore } from './license-store.ts';
import { createFeedHandler, startFeedService } from './server.ts';
import { generateKeypair, publicKeyPem, verifyBytes } from './signing.ts';
import type { StripeClient, StripeConfig, StripeEventLike } from './stripe.ts';
import type {
  LicenseActivation,
  LicenseStatus,
  LicenseStatusValue,
  SeedCatalog,
} from './types.ts';

const LIMITS = { rpm: null, rpd: null, tpm: null, tpd: null };

function seed(): SeedCatalog {
  // 'new-chat' must stay inside the 15-day free lag so the monthly snapshot
  // still excludes it: a fixed premiumSince date flips the test once it ages
  // past 15 days (hit 2026-11-20, when 2026-11-05 crossed the lag).
  const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  fiveDaysAgo.setUTCHours(0, 0, 0, 0);
  return {
    version: '2026.11.06',
    models: [
      {
        platform: 'groq',
        modelId: 'old-chat',
        displayName: 'Old',
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits: LIMITS,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
      {
        platform: 'groq',
        modelId: 'new-chat',
        displayName: 'New',
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits: LIMITS,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: fiveDaysAgo.toISOString(),
      },
    ],
    searchEngines: [
      {
        platform: 'tavily',
        engineId: 'old-search',
        displayName: 'Old',
        priority: 1,
        enabled: true,
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
    ],
    quirks: [],
  };
}

interface Running {
  base: string;
  key: string;
  publicPem: string;
  close: () => Promise<void>;
}

async function startServer(): Promise<Running> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-feed-'));
  const licenseStore = new LicenseStore(path.join(dir, 'licenses.json'));
  const { key } = licenseStore.issue();
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const server = http.createServer(
    createFeedHandler({
      catalogStore: new CatalogStore(seed()),
      licenseStore,
      privateKey,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return {
    base: `http://127.0.0.1:${addr.port}`,
    key,
    publicPem: publicKeyPem(privateKey),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function rawHttp(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

test('malformed Host header gets 400 and leaves the server alive (#145)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const port = Number(new URL(s.base).port);
  const raw = await rawHttp(
    port,
    'GET /healthz HTTP/1.1\r\nHost: [::1\r\nConnection: close\r\n\r\n',
  );
  assert.match(raw, /^HTTP\/1\.1 400 /);

  const health = await fetch(`${s.base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, version: '2026.11.06' });
});

test('missing Host header still serves /healthz (#145)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const port = Number(new URL(s.base).port);
  const raw = await rawHttp(
    port,
    'GET /healthz HTTP/1.0\r\nConnection: close\r\n\r\n',
  );
  assert.match(raw, /^HTTP\/1\.1 200 /);
  assert.match(raw, /"ok":true/);
});

test('GET /v1/latest without a key serves the monthly snapshot, signed', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/latest`);
  assert.equal(res.status, 200);
  const bytes = Buffer.from(await res.arrayBuffer());
  const sig = res.headers.get('x-catalog-signature');
  assert.ok(sig, 'missing x-catalog-signature');
  assert.equal(verifyBytes(s.publicPem, bytes, sig!), true);
  const doc = JSON.parse(bytes.toString('utf8')) as {
    tier: string;
    version: string;
    models: Array<{ modelId: string }>;
  };
  assert.equal(doc.tier, 'monthly');
  assert.equal(doc.version, '2026.11.06');
  assert.deepEqual(
    doc.models.map((m) => m.modelId),
    ['old-chat'],
  );
  assert.equal(JSON.stringify(doc).includes('benchmarks'), false);
});

test('GET /v1/latest with a valid Bearer key serves the live tier', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/latest`, {
    headers: { Authorization: `Bearer ${s.key}` },
  });
  const doc = (await res.json()) as {
    tier: string;
    models: Array<{ modelId: string }>;
  };
  assert.equal(doc.tier, 'live');
  assert.deepEqual(doc.models.map((m) => m.modelId).sort(), [
    'new-chat',
    'old-chat',
  ]);
});

// #642: the bearer scheme is case-insensitive (RFC 7235) and may be separated
// from the key by any run of whitespace.
test('bearer scheme matching is case-insensitive and whitespace-tolerant', async (t) => {
  const s = await startServer();
  t.after(s.close);
  for (const header of [
    `bearer ${s.key}`,
    `BEARER ${s.key}`,
    `BeArEr\t${s.key}`,
    `bearer    ${s.key}`,
  ]) {
    const latest = await fetch(`${s.base}/v1/latest`, {
      headers: { Authorization: header },
    });
    const doc = (await latest.json()) as {
      tier: string;
      models: Array<{ modelId: string }>;
    };
    assert.equal(doc.tier, 'live', `${header} should serve live tier`);
    assert.deepEqual(doc.models.map((m) => m.modelId).sort(), [
      'new-chat',
      'old-chat',
    ]);

    const check = await fetch(`${s.base}/v1/license/check`, {
      method: 'POST',
      headers: { Authorization: header },
    });
    assert.equal(check.status, 200, `${header} should pass license check`);
    const body = (await check.json()) as { valid: boolean };
    assert.equal(body.valid, true);
  }
});

test('GET /v1/latest with an invalid Bearer key falls back to monthly', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/latest`, {
    headers: { Authorization: 'Bearer lp_invalid' },
  });
  const doc = (await res.json()) as { tier: string };
  assert.equal(doc.tier, 'monthly');
});

test('GET /v1/latest?since=<current version>:<tier> returns 304 for the served tier', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/latest?since=2026.11.06:monthly`);
  assert.equal(res.status, 304);
  const other = await fetch(`${s.base}/v1/latest?since=2026.11.05:monthly`);
  assert.equal(other.status, 200);
});

test('GET /v1/latest?since is tier-aware, so a tier change refetches (#147)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const version = '2026.11.06';

  // Monthly entitlement: matching monthly token 304s; a live token, wrong
  // version, or legacy bare version gets the full monthly document.
  const monthly304 = await fetch(
    `${s.base}/v1/latest?since=${version}:monthly`,
  );
  assert.equal(monthly304.status, 304);
  const monthlyFromLive = await fetch(
    `${s.base}/v1/latest?since=${version}:live`,
  );
  assert.equal(monthlyFromLive.status, 200);
  assert.equal(
    ((await monthlyFromLive.json()) as { tier: string }).tier,
    'monthly',
  );
  const monthlyBare = await fetch(`${s.base}/v1/latest?since=${version}`);
  assert.equal(monthlyBare.status, 200);
  assert.equal(
    ((await monthlyBare.json()) as { tier: string }).tier,
    'monthly',
  );

  // Live entitlement: matching live token 304s; a monthly token gets the full
  // live document so a renewed/upgraded license stops serving the lagged tier.
  const headers = { Authorization: `Bearer ${s.key}` };
  const live304 = await fetch(`${s.base}/v1/latest?since=${version}:live`, {
    headers,
  });
  assert.equal(live304.status, 304);
  const liveFromMonthly = await fetch(
    `${s.base}/v1/latest?since=${version}:monthly`,
    { headers },
  );
  assert.equal(liveFromMonthly.status, 200);
  assert.equal(
    ((await liveFromMonthly.json()) as { tier: string }).tier,
    'live',
  );
});

test('GET /v1/latest keeps shared caches out: private, no-store and Vary: Authorization on 200 and 304, with or without a key', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const callers: Array<Record<string, string>> = [
    {},
    { Authorization: `Bearer ${s.key}` },
  ];
  for (const headers of callers) {
    const ok = await fetch(`${s.base}/v1/latest`, { headers });
    const { version, tier } = (await ok.json()) as {
      version: string;
      tier: string;
    };
    const notModified = await fetch(
      `${s.base}/v1/latest?since=${version}:${tier}`,
      { headers },
    );
    assert.equal(ok.status, 200);
    assert.equal(notModified.status, 304);
    for (const res of [ok, notModified]) {
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('vary'), 'Authorization');
    }
  }
});

test('POST /v1/license/activate: valid, unknown, and missing keys', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const post = (body: unknown): Promise<Response> =>
    fetch(`${s.base}/v1/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const ok = (await (await post({ key: s.key })).json()) as {
    valid: boolean;
    plan: string;
  };
  assert.equal(ok.valid, true);
  assert.equal(ok.plan, 'annual');
  const unknown = (await (await post({ key: 'lp_nope' })).json()) as {
    valid: boolean;
    reason: string;
  };
  assert.equal(unknown.valid, false);
  assert.equal(unknown.reason, 'unknown_key');
  const missing = await post({});
  assert.equal(missing.status, 400);
});

test('POST /v1/license/check: Bearer valid → LicenseStatus; none → 401', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ok = await fetch(`${s.base}/v1/license/check`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.key}` },
  });
  const body = (await ok.json()) as {
    valid: boolean;
    plan: string;
    checkedAtMs: number;
  };
  assert.equal(ok.status, 200);
  assert.equal(body.valid, true);
  assert.equal(body.plan, 'annual');
  assert.equal(typeof body.checkedAtMs, 'number');
  const noAuth = await fetch(`${s.base}/v1/license/check`, { method: 'POST' });
  assert.equal(noAuth.status, 401);
});

test('POST /v1/portal without Stripe configured returns a clear error', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.key }),
  });
  assert.equal(res.status, 501);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'billing_portal_not_configured');
});

test('POST /v1/stripe/webhook without Stripe configured returns not_configured', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/stripe/webhook`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(res.status, 501);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'stripe_not_configured');
});

/* ---- Stripe HTTP tests (fake Stripe client + fake store + fake email) ---- */

/** In-memory stand-in for LicenseStore, implementing the surface the
 *  handler and stripe.ts use (activate/check/find/issue + the Stripe
 *  seam). No test here touches the live Stripe API. */
class FakeLicenseStore {
  private byKey = new Map<string, LicenseRecord>();
  private bySub = new Map<string, LicenseRecord>();
  private pendingBySub = new Map<
    string,
    {
      status?: LicenseStatusValue;
      cancelAtPeriodEnd?: boolean;
      expiresAt?: string;
      eventCreated?: number;
    }
  >();

  issue(
    opts: {
      stripeCustomerId?: string;
      stripeSubscriptionId?: string;
      expiresAt?: string;
    } = {},
  ): { key: string; record: LicenseRecord } {
    const key = `lp_${crypto.randomBytes(32).toString('base64url')}`;
    const now = new Date();
    const record: LicenseRecord = {
      keyHash: `hash-${key}`,
      plan: 'annual',
      status: 'active',
      expiresAt:
        opts.expiresAt ??
        new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      createdAt: now.toISOString(),
      ...(opts.stripeCustomerId
        ? { stripeCustomerId: opts.stripeCustomerId }
        : {}),
      ...(opts.stripeSubscriptionId
        ? { stripeSubscriptionId: opts.stripeSubscriptionId }
        : {}),
    };
    const pending = opts.stripeSubscriptionId
      ? this.pendingBySub.get(opts.stripeSubscriptionId)
      : undefined;
    if (pending) {
      if (pending.status !== undefined) record.status = pending.status;
      if (pending.cancelAtPeriodEnd !== undefined)
        record.cancelAtPeriodEnd = pending.cancelAtPeriodEnd;
      if (pending.expiresAt !== undefined) record.expiresAt = pending.expiresAt;
      if (pending.eventCreated !== undefined)
        record.lastStripeEventCreated = pending.eventCreated;
      this.pendingBySub.delete(opts.stripeSubscriptionId!);
    }
    this.byKey.set(key, record);
    if (record.stripeSubscriptionId)
      this.bySub.set(record.stripeSubscriptionId, record);
    return { key, record };
  }

  issueForSubscription(opts: {
    stripeCustomerId?: string;
    stripeSubscriptionId: string;
    expiresAt?: string;
  }): { key: string; record: LicenseRecord } | null {
    if (this.bySub.get(opts.stripeSubscriptionId)) return null;
    return this.issue(opts);
  }

  find(key: string): LicenseRecord | null {
    return this.byKey.get(key) ?? null;
  }

  findByStripeSubscriptionId(subscriptionId: string): LicenseRecord | null {
    return this.bySub.get(subscriptionId) ?? null;
  }

  findByStripeCustomerId(customerId: string): LicenseRecord | null {
    const found = [...this.byKey.values()].filter(
      (r) => r.stripeCustomerId === customerId,
    );
    return found[found.length - 1] ?? null;
  }

  updateBySubscription(
    subscriptionId: string,
    patch: {
      status?: LicenseStatusValue;
      cancelAtPeriodEnd?: boolean;
      expiresAt?: string;
      eventCreated?: number;
    },
  ): boolean {
    const rec = this.bySub.get(subscriptionId);
    if (!rec) {
      const existing = this.pendingBySub.get(subscriptionId);
      if (existing) {
        if (
          patch.eventCreated !== undefined &&
          existing.eventCreated !== undefined &&
          patch.eventCreated <= existing.eventCreated
        )
          return false;
        const terminal =
          existing.status === 'canceled' ||
          existing.status === 'refunded' ||
          existing.status === 'expired';
        if (terminal && patch.status === 'active') return false;
        this.pendingBySub.set(subscriptionId, {
          status: patch.status ?? existing.status,
          cancelAtPeriodEnd:
            patch.cancelAtPeriodEnd ?? existing.cancelAtPeriodEnd,
          expiresAt: patch.expiresAt ?? existing.expiresAt,
          eventCreated: patch.eventCreated ?? existing.eventCreated,
        });
      } else {
        this.pendingBySub.set(subscriptionId, { ...patch });
      }
      return false;
    }
    const terminal =
      rec.status === 'canceled' ||
      rec.status === 'refunded' ||
      rec.status === 'expired';
    if (terminal && patch.status === 'active') return true;
    if (
      patch.eventCreated !== undefined &&
      rec.lastStripeEventCreated !== undefined &&
      patch.eventCreated <= rec.lastStripeEventCreated
    )
      return true;
    if (patch.status !== undefined) rec.status = patch.status;
    if (patch.cancelAtPeriodEnd !== undefined)
      rec.cancelAtPeriodEnd = patch.cancelAtPeriodEnd;
    if (patch.expiresAt !== undefined) rec.expiresAt = patch.expiresAt;
    if (patch.eventCreated !== undefined)
      rec.lastStripeEventCreated = patch.eventCreated;
    return true;
  }

  activate(key: string): LicenseActivation {
    const rec = this.find(key);
    if (!rec)
      return {
        valid: false,
        plan: null,
        status: null,
        expiresAt: null,
        reason: 'unknown_key',
      };
    if (rec.status === 'canceled')
      return {
        valid: false,
        plan: rec.plan,
        status: 'canceled',
        expiresAt: rec.expiresAt,
        reason: 'canceled',
      };
    if (rec.status === 'refunded')
      return {
        valid: false,
        plan: rec.plan,
        status: 'refunded',
        expiresAt: rec.expiresAt,
        reason: 'refunded',
      };
    if (rec.status === 'expired' || Date.parse(rec.expiresAt) <= Date.now()) {
      return {
        valid: false,
        plan: rec.plan,
        status: 'expired',
        expiresAt: rec.expiresAt,
        reason: 'expired',
      };
    }
    return {
      valid: true,
      plan: rec.plan,
      status: 'active',
      expiresAt: rec.expiresAt,
    };
  }

  check(key: string): LicenseStatus {
    const base: LicenseStatus = {
      valid: false,
      plan: null,
      status: null,
      expiresAt: null,
      checkedAtMs: Date.now(),
    };
    const rec = this.find(key);
    if (!rec) return { ...base, reason: 'unknown_key' };
    const activation = this.activate(key);
    return {
      valid: activation.valid,
      plan: activation.plan,
      status: activation.status,
      expiresAt: activation.expiresAt,
      ...(rec.cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : {}),
      ...(activation.reason ? { reason: activation.reason } : {}),
      checkedAtMs: Date.now(),
    };
  }

  asLicenseStore(): LicenseStore {
    return this as unknown as LicenseStore;
  }
}

interface HttpFakeStripe {
  client: StripeClient;
  /** Mutable: webhook tests set the event constructEvent returns. */
  event: StripeEventLike | null;
  portalCreated: unknown[];
  priceRetrieved: number;
  checkoutSessionsCreated: number;
}

function makeHttpFakeStripe(
  opts: {
    price?: {
      recurring: { interval: string; interval_count?: number | null } | null;
      unit_amount: number | null;
      currency: string;
    };
  } = {},
): HttpFakeStripe {
  const fake: HttpFakeStripe = {
    event: null,
    portalCreated: [],
    priceRetrieved: 0,
    checkoutSessionsCreated: 0,
    client: {
      prices: {
        retrieve: async () => {
          fake.priceRetrieved++;
          return (
            opts.price ?? {
              recurring: { interval: 'year', interval_count: 1 },
              unit_amount: 1900,
              currency: 'usd',
            }
          );
        },
      },
      checkout: {
        sessions: {
          create: async () => {
            fake.checkoutSessionsCreated++;
            return {
              id: 'cs_test_123',
              url: 'https://checkout.stripe.com/pay/cs_test_123',
            };
          },
        },
      },
      subscriptions: {
        retrieve: async (id: string) => ({
          id,
          customer: 'cus_http_2',
          status: 'active',
          items: { data: [{ current_period_end: 1893456000 }] },
          cancel_at_period_end: false,
        }),
      },
      customers: {
        retrieve: async (id: string) => ({ id, email: 'buyer@example.com' }),
      },
      billingPortal: {
        sessions: {
          create: async (params) => {
            fake.portalCreated.push(params);
            return { url: 'https://billing.stripe.com/session/http-test' };
          },
        },
      },
      webhooks: {
        constructEvent: (
          _payload: Buffer,
          signature: string,
          _secret: string,
        ) => {
          if (signature !== 'sig_valid') throw new Error('bad signature');
          if (!fake.event) throw new Error('no fake event configured');
          return fake.event;
        },
      },
    },
  };
  return fake;
}

interface StripeRunning {
  base: string;
  key: string;
  keyNoCustomer: string;
  store: FakeLicenseStore;
  fake: HttpFakeStripe;
  emails: PurchaseEmailInput[];
  close: () => Promise<void>;
}

async function startStripeServer(
  opts: {
    price?: {
      recurring: { interval: string; interval_count?: number | null } | null;
      unit_amount: number | null;
      currency: string;
    };
    portalUrl?: string | null;
    priceId?: string | null;
    webhookSecret?: string | null;
    secretKey?: string | null;
    now?: () => number;
  } = {},
): Promise<StripeRunning> {
  const store = new FakeLicenseStore();
  const { key } = store.issue({
    stripeCustomerId: 'cus_http_1',
    stripeSubscriptionId: 'sub_http_1',
  });
  const { key: keyNoCustomer } = store.issue();
  const emails: PurchaseEmailInput[] = [];
  const fake = makeHttpFakeStripe(opts);
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const stripeConfig: StripeConfig = {
    secretKey: opts.secretKey === undefined ? 'sk_test_fake' : opts.secretKey,
    priceId: opts.priceId === undefined ? 'price_test_19yr' : opts.priceId,
    webhookSecret:
      opts.webhookSecret === undefined ? 'whsec_test_fake' : opts.webhookSecret,
    portalUrl: opts.portalUrl ?? null,
    successUrl: 'https://example.test/premium/success',
    cancelUrl: 'https://example.test/premium/cancel',
    portalReturnUrl: null,
  };
  const server = http.createServer(
    createFeedHandler({
      catalogStore: new CatalogStore(seed()),
      licenseStore: store.asLicenseStore(),
      privateKey,
      stripeConfig,
      stripeClient: fake.client,
      emailSender: async (input) => {
        emails.push(input);
      },
      now: opts.now,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return {
    base: `http://127.0.0.1:${addr.port}`,
    key,
    keyNoCustomer,
    store,
    fake,
    emails,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('POST /v1/checkout with Stripe configured returns a Checkout URL', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'buyer@example.com' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string; sessionId: string };
  assert.equal(body.url, 'https://checkout.stripe.com/pay/cs_test_123');
  assert.equal(body.sessionId, 'cs_test_123');
});

test('POST /v1/checkout without Stripe configured returns not_configured', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/checkout`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(res.status, 501);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'stripe_not_configured');
});

test('POST /v1/checkout works without a webhook secret while the webhook stays not_configured (#419)', async (t) => {
  const s = await startStripeServer({ webhookSecret: null });
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/checkout`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string };
  assert.equal(body.url, 'https://checkout.stripe.com/pay/cs_test_123');
  const hook = await fetch(`${s.base}/v1/stripe/webhook`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(hook.status, 501);
  const hookBody = (await hook.json()) as { error: string };
  assert.equal(hookBody.error, 'stripe_not_configured');
});

test('POST /v1/portal works with only the Stripe secret key configured (#419)', async (t) => {
  const s = await startStripeServer({ priceId: null, webhookSecret: null });
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.key }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string };
  assert.equal(body.url, 'https://billing.stripe.com/session/http-test');
  assert.deepEqual(s.fake.portalCreated, [{ customer: 'cus_http_1' }]);
});

test('POST /v1/checkout with a non-annual price returns stripe_price_misconfigured', async (t) => {
  const s = await startStripeServer({
    price: {
      recurring: { interval: 'month', interval_count: 1 },
      unit_amount: 1900,
      currency: 'usd',
    },
  });
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/checkout`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(res.status, 500);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'stripe_price_misconfigured');
});

test('POST /v1/portal with a checkout-issued key creates a real portal session', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.key }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string };
  assert.equal(body.url, 'https://billing.stripe.com/session/http-test');
  assert.deepEqual(s.fake.portalCreated, [{ customer: 'cus_http_1' }]);
});

test('POST /v1/portal with a key with no customer id falls back to STRIPE_PORTAL_URL when set', async (t) => {
  const s = await startStripeServer({
    portalUrl: 'https://example.test/fixed-portal',
  });
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.keyNoCustomer }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string };
  assert.equal(body.url, 'https://example.test/fixed-portal');
  assert.equal(s.fake.portalCreated.length, 0);
});

test('POST /v1/portal with a key with no customer id and no fallback returns billing_portal_no_customer', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.keyNoCustomer }),
  });
  assert.equal(res.status, 501);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'billing_portal_no_customer');
});

test('POST /v1/portal works for a canceled or expired key, so a lapsed buyer can resubscribe', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  for (const status of ['canceled', 'expired', 'refunded'] as const) {
    s.store.updateBySubscription('sub_http_1', { status });
    const res = await fetch(`${s.base}/v1/portal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: s.key }),
    });
    assert.equal(res.status, 200, status);
    const body = (await res.json()) as { url: string };
    assert.equal(body.url, 'https://billing.stripe.com/session/http-test');
  }
  assert.equal(s.fake.portalCreated.length, 3);
});

test('POST /v1/portal leaves the real license row untouched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-portal-'));
  const store = new LicenseStore(path.join(dir, 'licenses.json'));
  const { key } = store.issue({
    stripeCustomerId: 'cus_real_1',
    stripeSubscriptionId: 'sub_real_1',
  });
  const before = JSON.stringify(store.find(key));
  const fake = makeHttpFakeStripe();
  const kp = generateKeypair();
  const stripeConfig: StripeConfig = {
    secretKey: 'sk_test_fake',
    priceId: 'price_test_19yr',
    webhookSecret: 'whsec_test_fake',
    portalUrl: null,
    successUrl: 'https://example.test/premium/success',
    cancelUrl: 'https://example.test/premium/cancel',
    portalReturnUrl: null,
  };
  const server = http.createServer(
    createFeedHandler({
      catalogStore: new CatalogStore(seed()),
      licenseStore: store,
      privateKey: crypto.createPrivateKey({
        key: kp.privatePem,
        format: 'pem',
      }),
      stripeConfig,
      stripeClient: fake.client,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  assert.equal(res.status, 200);
  assert.equal(fake.portalCreated.length, 1);
  assert.equal(JSON.stringify(store.find(key)), before);
});

test('POST /v1/portal rejects an unknown key', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  const res = await fetch(`${s.base}/v1/portal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'lp_not_a_real_key' }),
  });
  assert.equal(res.status, 400);
  assert.deepEqual(s.fake.portalCreated, []);
});

test('POST /v1/stripe/webhook checkout.session.completed issues a license and emails the key; replay is a duplicate', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  s.fake.event = {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_456',
        subscription: 'sub_http_2',
        customer: 'cus_http_2',
        customer_details: { email: 'buyer@example.com' },
        customer_email: null,
        payment_status: 'paid',
      },
    },
  };
  const postWebhook = (sig: string): Promise<Response> =>
    fetch(`${s.base}/v1/stripe/webhook`, {
      method: 'POST',
      headers: { 'stripe-signature': sig },
      body: '{}',
    });
  const first = await postWebhook('sig_valid');
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { issued: boolean };
  assert.equal(firstBody.issued, true);
  const record = s.store.findByStripeSubscriptionId('sub_http_2');
  assert.ok(record);
  assert.equal(record.stripeCustomerId, 'cus_http_2');
  assert.equal(record.expiresAt, '2030-01-01T00:00:00.000Z');
  assert.equal(s.emails.length, 1);
  assert.equal(s.emails[0].to, 'buyer@example.com');
  assert.ok(s.store.find(s.emails[0].key));

  const replay = await postWebhook('sig_valid');
  assert.equal(replay.status, 200);
  const replayBody = (await replay.json()) as { duplicate: boolean };
  assert.equal(replayBody.duplicate, true);
  assert.equal(s.emails.length, 1);
  assert.ok(s.store.findByStripeSubscriptionId('sub_http_2'));

  const bad = await postWebhook('sig_bad');
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as { error: string };
  assert.equal(badBody.error, 'invalid_signature');
});

test('POST /v1/stripe/webhook customer.subscription.deleted cancels the license', async (t) => {
  const s = await startStripeServer();
  t.after(s.close);
  s.fake.event = {
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: 'sub_http_1',
        customer: 'cus_http_1',
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1893456000 }] },
      },
    },
  };
  const res = await fetch(`${s.base}/v1/stripe/webhook`, {
    method: 'POST',
    headers: { 'stripe-signature': 'sig_valid' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { updated: boolean; status: string };
  assert.equal(body.updated, true);
  assert.equal(body.status, 'canceled');
  const check = await fetch(`${s.base}/v1/license/check`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.key}` },
  });
  const status = (await check.json()) as {
    valid: boolean;
    status: string;
    reason: string;
  };
  assert.equal(status.valid, false);
  assert.equal(status.status, 'canceled');
  assert.equal(status.reason, 'canceled');
});

test('POST /v1/checkout is rate limited: burst past the limit gets 429 and never reaches Stripe', async (t) => {
  let now = 1_000_000;
  const s = await startStripeServer({ now: () => now });
  t.after(s.close);
  const postCheckout = (): Promise<Response> =>
    fetch(`${s.base}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'burst@example.com' }),
    });
  const statuses: number[] = [];
  for (let i = 0; i < 20; i++) statuses.push((await postCheckout()).status);
  const okCount = statuses.filter((status) => status === 200).length;
  assert.ok(
    okCount > 0,
    'expected some checkout requests to succeed before the limit',
  );
  assert.ok(
    okCount < statuses.length,
    `expected the burst to be rate limited, got ${statuses.join(',')}`,
  );
  assert.ok(statuses.includes(429), `expected a 429 in ${statuses.join(',')}`);
  // Every request past the limit stopped before calling the Stripe client.
  assert.equal(s.fake.checkoutSessionsCreated, okCount);
  assert.equal(s.fake.priceRetrieved, okCount);

  const limited = await postCheckout();
  assert.equal(limited.status, 429);
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(
    Number.isInteger(retryAfter) && retryAfter > 0,
    `expected positive integer Retry-After, got ${limited.headers.get('retry-after')}`,
  );
  const body = (await limited.json()) as { error: string };
  assert.equal(body.error, 'rate_limited');
  assert.equal(s.fake.checkoutSessionsCreated, okCount);

  // Advance the clock past the window: the limiter refills and Stripe is reachable again.
  now += 120_000;
  const afterRefill = await postCheckout();
  assert.equal(afterRefill.status, 200);
  assert.equal(s.fake.checkoutSessionsCreated, okCount + 1);
});

test('POST /v1/license/check stays available under a checkout burst (separate, looser route class)', async (t) => {
  const s = await startStripeServer({ now: () => 2_000_000 });
  t.after(s.close);
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${s.base}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.ok(res.status === 200 || res.status === 429);
  }
  const limitedCheckout = await fetch(`${s.base}/v1/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(limitedCheckout.status, 429);
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${s.base}/v1/license/check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.key}` },
    });
    assert.equal(
      res.status,
      200,
      `license check ${i} should still succeed under a checkout burst`,
    );
    const body = (await res.json()) as { valid: boolean };
    assert.equal(body.valid, true);
  }
});

// #102: every POST route reads its body through readBody, so a client that
// declares or streams more than the cap must be rejected without the handler
// buffering the whole body or running the route.
const OVERSIZE_REQUEST_BYTES = 1024 * 1024 + 1;

test('POST routes reject a body over the declared size cap with 413 (#102)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const routes = [
    '/v1/license/activate',
    '/v1/checkout',
    '/v1/portal',
    '/v1/stripe/webhook',
  ];
  const body = 'x'.repeat(OVERSIZE_REQUEST_BYTES);
  for (const route of routes) {
    const res = await fetch(`${s.base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 413, `${route} should reject an oversized body`);
    const payload = (await res.json()) as { error?: string };
    assert.equal(payload.error, 'payload_too_large');
  }
  // The server still serves normal requests afterwards.
  const activate = await fetch(`${s.base}/v1/license/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: s.key }),
  });
  assert.equal(activate.status, 200);
});

test('streaming a chunked body past the cap is rejected without waiting for the end (#102)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const port = Number(new URL(s.base).port);
  for (const route of [
    '/v1/license/activate',
    '/v1/checkout',
    '/v1/portal',
    '/v1/stripe/webhook',
  ]) {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `POST ${route} HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`,
        );
        const chunk = 'a'.repeat(64 * 1024);
        const frame = `${chunk.length.toString(16)}\r\n${chunk}\r\n`;
        // 17 × 64 KiB = 1.0625 MiB, just past the 1 MiB cap, then stop without
        // the terminating zero-length chunk: a server that waits for 'end'
        // would hang here.
        for (let i = 0; i < 17; i++) socket.write(frame);
      });
      let data = '';
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(data);
      };
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new Error(`timed out waiting for oversize rejection on ${route}`),
        );
      }, 2000);
      socket.on('data', (c) => {
        data += c.toString('utf8');
        if (data.includes('payload_too_large')) finish();
      });
      socket.on('end', finish);
      socket.on('close', finish);
      socket.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        // Closing the connection while the client is still writing surfaces as
        // EPIPE/ECONNRESET; the issue allows 413 or a closed connection.
        if (err.code === 'ECONNRESET' || err.code === 'EPIPE') resolve(data);
        else reject(err);
      });
    });
    if (raw.trim().length > 0) {
      assert.match(
        raw,
        /^HTTP\/1\.1 413 /,
        `${route} must only answer 413, never run the route handler`,
      );
      assert.match(raw, /payload_too_large/);
    }
    const health = await fetch(`${s.base}/healthz`);
    assert.equal(
      health.status,
      200,
      `${route} overflow must leave the server alive`,
    );
  }
});

test('startFeedService sets bounded header and request timeouts (#102)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-feed-'));
  const licenseStore = new LicenseStore(path.join(dir, 'licenses.json'));
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const log = console.log;
  console.log = () => {};
  const server = startFeedService(
    {
      catalogStore: new CatalogStore(seed()),
      licenseStore,
      privateKey,
    },
    0,
    '127.0.0.1',
  );
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    assert.equal(server.headersTimeout, 10_000);
    assert.equal(server.requestTimeout, 30_000);
  } finally {
    console.log = log;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
