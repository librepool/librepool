import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkAnnualPrice,
  createCheckoutSession,
  createPortalSession,
  handleStripeWebhook,
  loadStripeConfig,
  mapSubscriptionStatus,
  PORTAL_NO_CUSTOMER,
  stripeIsConfigured,
  stripeWebhookConfigured,
  type StripeClient,
  type StripeConfig,
  type StripeEventLike,
  type StripeSubscriptionLike,
} from './stripe.ts';
import type { LicenseRecord, LicenseStore } from './license-store.ts';
import type { PurchaseEmailInput } from './email.ts';

/**
 * Fake Stripe client + fake license store. No test here touches the live
 * Stripe API: the client is injected into every function under test, and
 * the store is in-memory.
 */

function testConfig(overrides: Partial<StripeConfig> = {}): StripeConfig {
  return {
    secretKey: 'sk_test_fake',
    priceId: 'price_test_19yr',
    webhookSecret: 'whsec_test_fake',
    portalUrl: null,
    successUrl: 'https://example.test/premium/success',
    cancelUrl: 'https://example.test/premium/cancel',
    portalReturnUrl: null,
    ...overrides,
  };
}

const UNCONFIGURED: StripeConfig = {
  secretKey: null,
  priceId: null,
  webhookSecret: null,
  portalUrl: null,
  successUrl: 'https://example.test/premium/success',
  cancelUrl: 'https://example.test/premium/cancel',
  portalReturnUrl: null,
};

class FakeStore {
  records: LicenseRecord[] = [];
  private byKey = new Map<string, LicenseRecord>();
  private pendingBySub = new Map<
    string,
    {
      status?: LicenseRecord['status'];
      cancelAtPeriodEnd?: boolean;
      expiresAt?: string;
      eventCreated?: number;
    }
  >();
  issued = 0;

  issue(
    opts: {
      stripeCustomerId?: string;
      stripeSubscriptionId?: string;
      expiresAt?: string;
    } = {},
  ): { key: string; record: LicenseRecord } {
    this.issued += 1;
    const key = `lp_test_${this.issued}_${'k'.repeat(20)}`;
    const record: LicenseRecord = {
      keyHash: `hash-${this.issued}`,
      plan: 'annual',
      status: 'active',
      expiresAt:
        opts.expiresAt ??
        new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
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
    this.records.push(record);
    this.byKey.set(key, record);
    return { key, record };
  }

  issueForSubscription(opts: {
    stripeCustomerId?: string;
    stripeSubscriptionId: string;
    expiresAt?: string;
  }): { key: string; record: LicenseRecord } | null {
    if (this.findByStripeSubscriptionId(opts.stripeSubscriptionId)) return null;
    return this.issue(opts);
  }

  /** Seed a record under a known key (portal tests). */
  seed(key: string, record: Omit<LicenseRecord, 'keyHash'>): void {
    const full: LicenseRecord = { ...record, keyHash: `hash-${key}` };
    this.records.push(full);
    this.byKey.set(key, full);
  }

  find(key: string): LicenseRecord | null {
    return this.byKey.get(key) ?? null;
  }

  findByStripeSubscriptionId(subscriptionId: string): LicenseRecord | null {
    return (
      this.records.find((r) => r.stripeSubscriptionId === subscriptionId) ??
      null
    );
  }

  findByStripeCustomerId(customerId: string): LicenseRecord | null {
    const found = this.records.filter((r) => r.stripeCustomerId === customerId);
    return found[found.length - 1] ?? null;
  }

  updateBySubscription(
    subscriptionId: string,
    patch: {
      status?: LicenseRecord['status'];
      cancelAtPeriodEnd?: boolean;
      expiresAt?: string;
      eventCreated?: number;
    },
  ): boolean {
    const rec = this.findByStripeSubscriptionId(subscriptionId);
    if (!rec) {
      const existing = this.pendingBySub.get(subscriptionId);
      if (existing) {
        const terminal =
          existing.status === 'canceled' ||
          existing.status === 'refunded' ||
          existing.status === 'expired';
        if (terminal && patch.status === 'active') return false;
        const incomingTerminal =
          patch.status === 'canceled' ||
          patch.status === 'refunded' ||
          patch.status === 'expired';
        if (
          patch.eventCreated !== undefined &&
          existing.eventCreated !== undefined &&
          (patch.eventCreated < existing.eventCreated ||
            (patch.eventCreated === existing.eventCreated &&
              (terminal || !incomingTerminal)))
        )
          return false;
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
    const incomingTerminal =
      patch.status === 'canceled' ||
      patch.status === 'refunded' ||
      patch.status === 'expired';
    if (
      patch.eventCreated !== undefined &&
      rec.lastStripeEventCreated !== undefined &&
      (patch.eventCreated < rec.lastStripeEventCreated ||
        (patch.eventCreated === rec.lastStripeEventCreated &&
          (terminal || !incomingTerminal)))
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

  asLicenseStore(): LicenseStore {
    return this as unknown as LicenseStore;
  }
}

interface FakeStripeOptions {
  price?: {
    recurring: { interval: string; interval_count?: number | null } | null;
    unit_amount: number | null;
    currency: string;
  };
  priceError?: Error;
  checkoutUrl?: string | null;
  checkoutError?: Error;
  subscription?: {
    id: string;
    customer: string;
    status: string;
    items: { data: Array<{ current_period_end: number }> };
    cancel_at_period_end: boolean;
  };
  subscriptionError?: Error;
  customerEmail?: string | null;
  customerError?: Error;
  portalUrl?: string;
  portalError?: Error;
  event?: StripeEventLike | null;
}

interface FakeStripe {
  client: StripeClient;
  calls: {
    pricesRetrieved: string[];
    checkoutCreated: unknown[];
    subscriptionsRetrieved: string[];
    customersRetrieved: string[];
    portalCreated: unknown[];
    constructEventArgs: Array<{
      payload: Buffer;
      signature: string;
      secret: string;
    }>;
  };
  /** Mutable: webhook tests set the event the fake constructEvent returns. */
  event: StripeEventLike | null;
}

function makeFakeStripe(opts: FakeStripeOptions = {}): FakeStripe {
  const calls: FakeStripe['calls'] = {
    pricesRetrieved: [],
    checkoutCreated: [],
    subscriptionsRetrieved: [],
    customersRetrieved: [],
    portalCreated: [],
    constructEventArgs: [],
  };
  const fake: FakeStripe = {
    event: opts.event ?? null,
    calls,
    client: {
      prices: {
        retrieve: async (id: string) => {
          calls.pricesRetrieved.push(id);
          if (opts.priceError) throw opts.priceError;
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
          create: async (params) => {
            calls.checkoutCreated.push(params);
            if (opts.checkoutError) throw opts.checkoutError;
            return {
              id: 'cs_test_123',
              url:
                opts.checkoutUrl === undefined
                  ? 'https://checkout.stripe.com/pay/cs_test_123'
                  : opts.checkoutUrl,
            };
          },
        },
      },
      subscriptions: {
        retrieve: async (id: string) => {
          calls.subscriptionsRetrieved.push(id);
          if (opts.subscriptionError) throw opts.subscriptionError;
          return (
            opts.subscription ?? {
              id,
              customer: 'cus_test_1',
              status: 'active',
              items: { data: [{ current_period_end: 1893456000 }] },
              cancel_at_period_end: false,
            }
          );
        },
      },
      customers: {
        retrieve: async (id: string) => {
          calls.customersRetrieved.push(id);
          if (opts.customerError) throw opts.customerError;
          return {
            id,
            email:
              opts.customerEmail === undefined
                ? 'buyer@example.com'
                : opts.customerEmail,
          };
        },
      },
      billingPortal: {
        sessions: {
          create: async (params) => {
            calls.portalCreated.push(params);
            if (opts.portalError) throw opts.portalError;
            return {
              url: opts.portalUrl ?? 'https://billing.stripe.com/session/test',
            };
          },
        },
      },
      webhooks: {
        constructEvent: (
          payload: Buffer,
          signature: string,
          secret: string,
        ) => {
          calls.constructEventArgs.push({ payload, signature, secret });
          if (signature !== 'sig_valid') {
            throw new Error(
              'No signatures found matching the expected signature version for payload',
            );
          }
          if (!fake.event) throw new Error('no fake event configured');
          return fake.event;
        },
      },
    },
  };
  return fake;
}

function checkoutCompletedEvent(
  overrides: {
    subscription?: string | { id: string } | null;
    customer?: string | null;
    email?: string | null;
    customerEmail?: string | null;
    paymentStatus?: string | null;
  } = {},
): StripeEventLike {
  return {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_123',
        subscription:
          overrides.subscription === undefined
            ? 'sub_test_1'
            : overrides.subscription,
        customer:
          overrides.customer === undefined ? 'cus_test_1' : overrides.customer,
        customer_details: {
          email:
            overrides.email === undefined
              ? 'buyer@example.com'
              : overrides.email,
        },
        customer_email: overrides.customerEmail ?? null,
        payment_status:
          overrides.paymentStatus === undefined
            ? 'paid'
            : overrides.paymentStatus,
      },
    },
  };
}

function subscriptionEvent(
  type: 'customer.subscription.updated' | 'customer.subscription.deleted',
  object: Record<string, unknown>,
  created?: number,
): StripeEventLike {
  return {
    type,
    ...(created !== undefined ? { created } : {}),
    data: { object },
  };
}

test('loadStripeConfig picks up success/cancel URLs and defaults to librepool.com placeholders', () => {
  const cfg = loadStripeConfig({
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_PRICE_ID: 'price_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_SUCCESS_URL: 'https://shop.example.test/success',
    STRIPE_CANCEL_URL: 'https://shop.example.test/cancel',
    STRIPE_PORTAL_RETURN_URL: 'https://shop.example.test/account',
  });
  assert.equal(cfg.successUrl, 'https://shop.example.test/success');
  assert.equal(cfg.cancelUrl, 'https://shop.example.test/cancel');
  assert.equal(cfg.portalReturnUrl, 'https://shop.example.test/account');
  const defaults = loadStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_x' });
  assert.equal(defaults.successUrl, 'https://librepool.com/premium/success');
  assert.equal(defaults.cancelUrl, 'https://librepool.com/premium/cancel');
  assert.equal(defaults.portalReturnUrl, null);
});

test('checkAnnualPrice accepts $19/yr annual and rejects everything else', () => {
  const annual = {
    recurring: { interval: 'year', interval_count: 1 },
    unit_amount: 1900,
    currency: 'usd',
  };
  assert.equal(checkAnnualPrice(annual), null);
  assert.match(
    checkAnnualPrice({
      recurring: { interval: 'month', interval_count: 1 },
      unit_amount: 1900,
      currency: 'usd',
    })!,
    /month/,
  );
  assert.match(
    checkAnnualPrice({ recurring: null, unit_amount: 1900, currency: 'usd' })!,
    /not recurring/,
  );
  assert.match(
    checkAnnualPrice({
      recurring: { interval: 'year', interval_count: 1 },
      unit_amount: 2900,
      currency: 'usd',
    })!,
    /2900/,
  );
  assert.match(
    checkAnnualPrice({
      recurring: { interval: 'year', interval_count: 1 },
      unit_amount: 1900,
      currency: 'eur',
    })!,
    /eur/,
  );
  assert.match(
    checkAnnualPrice({
      recurring: { interval: 'year', interval_count: 2 },
      unit_amount: 1900,
      currency: 'usd',
    })!,
    /2 years/,
  );
});

test('createCheckoutSession: verifies the price, then returns {url, sessionId}', async () => {
  const fake = makeFakeStripe();
  const result = await createCheckoutSession(fake.client, testConfig(), {
    email: 'buyer@example.com',
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    url: 'https://checkout.stripe.com/pay/cs_test_123',
    sessionId: 'cs_test_123',
  });
  assert.deepEqual(fake.calls.pricesRetrieved, ['price_test_19yr']);
  assert.equal(fake.calls.checkoutCreated.length, 1);
  const params = fake.calls.checkoutCreated[0] as Record<string, unknown>;
  assert.equal(params.mode, 'subscription');
  assert.deepEqual(params.line_items, [
    { price: 'price_test_19yr', quantity: 1 },
  ]);
  assert.equal(params.success_url, 'https://example.test/premium/success');
  assert.equal(params.cancel_url, 'https://example.test/premium/cancel');
  assert.equal(params.customer_email, 'buyer@example.com');
});

test('createCheckoutSession: 501 when Stripe is not configured', async () => {
  const fake = makeFakeStripe();
  const result = await createCheckoutSession(fake.client, UNCONFIGURED);
  assert.equal(result.status, 501);
  assert.equal(result.body.error, 'stripe_not_configured');
  assert.equal(fake.calls.pricesRetrieved.length, 0);
});

test('createCheckoutSession: 500 stripe_price_misconfigured when the price is not $19/yr', async () => {
  const fake = makeFakeStripe({
    price: {
      recurring: { interval: 'month', interval_count: 1 },
      unit_amount: 1900,
      currency: 'usd',
    },
  });
  const result = await createCheckoutSession(fake.client, testConfig());
  assert.equal(result.status, 500);
  assert.equal(result.body.error, 'stripe_price_misconfigured');
  assert.match(String(result.body.detail), /month/);
  assert.equal(fake.calls.checkoutCreated.length, 0);
});

test('createCheckoutSession: 500 stripe_price_lookup_failed when the price cannot be fetched', async () => {
  const fake = makeFakeStripe({
    priceError: new Error('No such price: price_test_19yr'),
  });
  const result = await createCheckoutSession(fake.client, testConfig());
  assert.equal(result.status, 500);
  assert.equal(result.body.error, 'stripe_price_lookup_failed');
});

test('createCheckoutSession: 502 when Stripe returns a session without a URL', async () => {
  const fake = makeFakeStripe({ checkoutUrl: null });
  const result = await createCheckoutSession(fake.client, testConfig());
  assert.equal(result.status, 502);
  assert.equal(result.body.error, 'stripe_checkout_failed');
});

test('createCheckoutSession: 502 when session creation throws', async () => {
  const fake = makeFakeStripe({ checkoutError: new Error('api error') });
  const result = await createCheckoutSession(fake.client, testConfig());
  assert.equal(result.status, 502);
  assert.equal(result.body.error, 'stripe_checkout_failed');
});

test('createPortalSession: creates a portal session for the stored customer id', async () => {
  const store = new FakeStore();
  store.seed('lp_portal_key', {
    plan: 'annual',
    status: 'active',
    expiresAt: '2027-11-07T00:00:00.000Z',
    createdAt: '2026-11-07T00:00:00.000Z',
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe();
  const result = await createPortalSession(
    fake.client,
    store.asLicenseStore(),
    'lp_portal_key',
    testConfig(),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    url: 'https://billing.stripe.com/session/test',
  });
  assert.deepEqual(fake.calls.portalCreated, [{ customer: 'cus_test_1' }]);
});

test('createPortalSession: 501 billing_portal_no_customer when the key has no customer id', async () => {
  const store = new FakeStore();
  store.seed('lp_dev_key', {
    plan: 'annual',
    status: 'active',
    expiresAt: '2027-11-07T00:00:00.000Z',
    createdAt: '2026-11-07T00:00:00.000Z',
  });
  const fake = makeFakeStripe();
  const result = await createPortalSession(
    fake.client,
    store.asLicenseStore(),
    'lp_dev_key',
    testConfig(),
  );
  assert.equal(result.status, 501);
  assert.equal(result.body.error, PORTAL_NO_CUSTOMER);
  assert.equal(fake.calls.portalCreated.length, 0);
});

test('createPortalSession: 400 for an unknown key, 501 when not configured', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe();
  const unknown = await createPortalSession(
    fake.client,
    store.asLicenseStore(),
    'lp_nope',
    testConfig(),
  );
  assert.equal(unknown.status, 400);
  const unconfigured = await createPortalSession(
    fake.client,
    store.asLicenseStore(),
    'lp_nope',
    UNCONFIGURED,
  );
  assert.equal(unconfigured.status, 501);
  assert.equal(unconfigured.body.error, 'stripe_not_configured');
});

test('handleStripeWebhook: 501 when Stripe is not configured', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe();
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    UNCONFIGURED,
    { client: fake.client },
  );
  assert.equal(result.status, 501);
  assert.equal(result.body.error, 'stripe_not_configured');
});

test('handleStripeWebhook: 400 on a missing or invalid signature', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe({ event: checkoutCompletedEvent() });
  const missing = await handleStripeWebhook(
    Buffer.from('{}'),
    null,
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error, 'invalid_signature');
  const bad = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_bad',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_signature');
  assert.equal(store.issued, 0);
});

test('handleStripeWebhook checkout.session.completed: issues one license and emails the key once', async () => {
  const store = new FakeStore();
  const sent: PurchaseEmailInput[] = [];
  const fake = makeFakeStripe({ event: checkoutCompletedEvent() });
  const result = await handleStripeWebhook(
    Buffer.from('{"id":"evt_1"}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    {
      client: fake.client,
      sendEmail: async (input) => {
        sent.push(input);
      },
    },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.issued, true);
  assert.equal(store.issued, 1);
  assert.equal(fake.calls.constructEventArgs.length, 1);
  assert.equal(fake.calls.constructEventArgs[0].signature, 'sig_valid');
  assert.equal(fake.calls.constructEventArgs[0].secret, 'whsec_test_fake');
  const record = store.findByStripeSubscriptionId('sub_test_1');
  assert.ok(record);
  assert.equal(record.stripeCustomerId, 'cus_test_1');
  assert.equal(record.stripeSubscriptionId, 'sub_test_1');
  // current_period_end 1893456000 → 2030-01-01.
  assert.equal(record.expiresAt, '2030-01-01T00:00:00.000Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'buyer@example.com');
  assert.equal(sent[0].expiresAt, '2030-01-01T00:00:00.000Z');
  // The emailed key is the issued key.
  assert.ok(store.find(sent[0].key));
});

test('handleStripeWebhook checkout.session.completed: a replay issues no second key and sends no second email', async () => {
  const store = new FakeStore();
  const sent: PurchaseEmailInput[] = [];
  const fake = makeFakeStripe({ event: checkoutCompletedEvent() });
  const deps = {
    client: fake.client,
    sendEmail: async (input: PurchaseEmailInput) => {
      sent.push(input);
    },
  };
  const first = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(first.status, 200);
  const replay = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 1);
});

test('handleStripeWebhook checkout.session.completed: concurrent duplicate deliveries issue one license and send one email (#146)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LicenseStore } = await import('./license-store.ts');
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-stripe-dup-concurrent-'),
  );
  const store = new LicenseStore(path.join(dir, 'licenses.db'));
  try {
    const fake = makeFakeStripe({
      event: checkoutCompletedEvent({
        subscription: 'sub_dup_concurrent',
        customer: 'cus_dup_concurrent',
        email: 'dup@example.com',
      }),
    });
    let releaseRetrieve!: () => void;
    const retrieveGate = new Promise<void>((resolve) => {
      releaseRetrieve = resolve;
    });
    let retrievals = 0;
    fake.client.subscriptions.retrieve = async () => {
      retrievals += 1;
      await retrieveGate;
      return {
        id: 'sub_dup_concurrent',
        customer: 'cus_dup_concurrent',
        status: 'active',
        items: { data: [{ current_period_end: 1893456000 }] },
        cancel_at_period_end: false,
      };
    };
    const sent: PurchaseEmailInput[] = [];
    const deps = {
      client: fake.client,
      sendEmail: async (input: PurchaseEmailInput) => {
        sent.push(input);
      },
    };

    const first = handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      deps,
    );
    const second = handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      deps,
    );
    assert.equal(
      retrievals,
      2,
      'both deliveries passed the pre-check and are waiting on Stripe',
    );
    releaseRetrieve();
    const results = await Promise.all([first, second]);

    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200],
    );
    assert.equal(results.filter((r) => r.body.issued === true).length, 1);
    assert.equal(results.filter((r) => r.body.duplicate === true).length, 1);
    assert.equal(store.size, 1, 'one license row for the subscription');
    assert.equal(sent.length, 1, 'only the winning issuance emails the buyer');
    assert.ok(store.find(sent[0].key));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleStripeWebhook subscription.deleted cancels a subscription that has legacy duplicate rows (#146)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { LicenseStore } = await import('./license-store.ts');
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-stripe-dup-cancel-'),
  );
  const file = path.join(dir, 'licenses.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE licenses (
      key_hash TEXT PRIMARY KEY, plan TEXT NOT NULL, status TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      stripe_customer_id TEXT, stripe_subscription_id TEXT
    );
    CREATE INDEX idx_licenses_stripe_subscription_id ON licenses (stripe_subscription_id);
    CREATE TABLE license_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_hash TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
    );
  `);
  const insert = legacy.prepare(
    'INSERT INTO licenses (key_hash, plan, status, expires_at, created_at, stripe_subscription_id) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const keyHash of ['legacy_dup_1', 'legacy_dup_2']) {
    insert.run(
      keyHash,
      'annual',
      'active',
      '2030-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      'sub_legacy_dup',
    );
  }
  legacy.close();

  const store = new LicenseStore(file);
  try {
    const fake = makeFakeStripe({
      event: subscriptionEvent(
        'customer.subscription.deleted',
        {
          id: 'sub_legacy_dup',
          customer: 'cus_legacy_dup',
          status: 'canceled',
          cancel_at_period_end: false,
          items: { data: [{ current_period_end: 1893456000 }] },
        },
        300,
      ),
    });
    const result = await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      { client: fake.client },
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.updated, true);

    const check = new DatabaseSync(file, { readOnly: true });
    try {
      const active = check
        .prepare(
          "SELECT COUNT(*) AS n FROM licenses WHERE stripe_subscription_id = ? AND status = 'active'",
        )
        .get('sub_legacy_dup') as { n: number };
      assert.equal(
        active.n,
        0,
        'no duplicate license remains active after cancellation',
      );
    } finally {
      check.close();
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleStripeWebhook checkout.session.completed: waits when payment is not settled or subscription is incomplete (#236)', async () => {
  for (const scenario of [
    { paymentStatus: 'processing', subscriptionStatus: 'active' },
    { paymentStatus: 'unstarted', subscriptionStatus: 'active' },
    { paymentStatus: 'paid', subscriptionStatus: 'incomplete' },
  ]) {
    const store = new FakeStore();
    const sent: PurchaseEmailInput[] = [];
    const fake = makeFakeStripe({
      event: checkoutCompletedEvent({ paymentStatus: scenario.paymentStatus }),
      subscription: {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: scenario.subscriptionStatus,
        items: { data: [{ current_period_end: 1893456000 }] },
        cancel_at_period_end: false,
      },
    });
    const result = await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store.asLicenseStore(),
      testConfig(),
      {
        client: fake.client,
        sendEmail: async (input) => {
          sent.push(input);
        },
      },
    );
    assert.equal(result.status, 200, JSON.stringify(scenario));
    assert.equal(result.body.pending_payment, true, JSON.stringify(scenario));
    assert.equal(store.issued, 0, JSON.stringify(scenario));
    assert.equal(sent.length, 0, JSON.stringify(scenario));
    assert.equal(
      store.findByStripeSubscriptionId('sub_test_1'),
      null,
      JSON.stringify(scenario),
    );
  }
});

test('handleStripeWebhook subscription.updated issues once when a pending subscription becomes active, then replays safely (#236)', async () => {
  const store = new FakeStore();
  const sent: PurchaseEmailInput[] = [];
  const fake = makeFakeStripe({
    event: checkoutCompletedEvent({ paymentStatus: 'processing' }),
    subscription: {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'incomplete',
      items: { data: [{ current_period_end: 1893456000 }] },
      cancel_at_period_end: false,
    },
  });
  const deps = {
    client: fake.client,
    sendEmail: async (input: PurchaseEmailInput) => {
      sent.push(input);
    },
  };

  const pending = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(pending.status, 200);
  assert.equal(store.issued, 0);
  assert.equal(sent.length, 0);

  fake.event = subscriptionEvent(
    'customer.subscription.updated',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    },
    100,
  );
  const active = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(active.status, 200);
  assert.equal(active.body.issued, true);
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'buyer@example.com');
  assert.deepEqual(fake.calls.customersRetrieved, ['cus_test_1']);
  const record = store.findByStripeSubscriptionId('sub_test_1');
  assert.ok(record);
  assert.equal(record.status, 'active');
  assert.equal(record.expiresAt, '2031-01-01T00:00:00.000Z');

  const replayUpdated = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(replayUpdated.status, 200);
  assert.equal(replayUpdated.body.updated, true);
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 1);

  fake.event = checkoutCompletedEvent({ paymentStatus: 'paid' });
  const lateCheckout = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    deps,
  );
  assert.equal(lateCheckout.status, 200);
  assert.equal(lateCheckout.body.duplicate, true);
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 1);
});

test('handleStripeWebhook subscription.updated active: customer lookup failure is 502 and issues no key (#236)', async () => {
  const store = new FakeStore();
  const sent: PurchaseEmailInput[] = [];
  const fake = makeFakeStripe({
    event: subscriptionEvent(
      'customer.subscription.updated',
      {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'active',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1924992000 }] },
      },
      100,
    ),
    customerError: new Error('stripe down'),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    {
      client: fake.client,
      sendEmail: async (input) => {
        sent.push(input);
      },
    },
  );
  assert.equal(result.status, 502);
  assert.equal(result.body.error, 'stripe_customer_lookup_failed');
  assert.equal(store.issued, 0);
  assert.equal(sent.length, 0);
});

test('handleStripeWebhook checkout.session.completed: no buyer email still issues, but reports email missing', async () => {
  const store = new FakeStore();
  const sent: PurchaseEmailInput[] = [];
  const fake = makeFakeStripe({
    event: checkoutCompletedEvent({ email: null }),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    {
      client: fake.client,
      sendEmail: async (input) => {
        sent.push(input);
      },
    },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.issued, true);
  assert.equal(result.body.email, 'missing');
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 0);
});

test('handleStripeWebhook checkout.session.completed: a failed email is a loud 500, license still issued', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe({ event: checkoutCompletedEvent() });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    {
      client: fake.client,
      sendEmail: async () => {
        throw new Error('resend down');
      },
    },
  );
  assert.equal(result.status, 500);
  assert.equal(result.body.error, 'purchase_email_failed');
  assert.equal(store.issued, 1);
  // Stripe retries the failed webhook; the retry hits the idempotency
  // branch (200, duplicate) and cannot re-send the key — the store keeps
  // only a hash, so the undelivered key must be replaced manually.
  const sent: PurchaseEmailInput[] = [];
  const retry = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    {
      client: fake.client,
      sendEmail: async (input) => {
        sent.push(input);
      },
    },
  );
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(store.issued, 1);
  assert.equal(sent.length, 0);
});

test('handleStripeWebhook customer.subscription.updated: flips status, cancel flag, and expiry', async () => {
  const store = new FakeStore();
  const { record } = store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  assert.equal(record.status, 'active');
  const fake = makeFakeStripe({
    event: subscriptionEvent(
      'customer.subscription.updated',
      {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'active',
        cancel_at_period_end: true,
        items: { data: [{ current_period_end: 1924992000 }] },
      },
      100,
    ),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.updated, true);
  const updated = store.findByStripeSubscriptionId('sub_test_1')!;
  assert.equal(updated.cancelAtPeriodEnd, true);
  assert.equal(updated.expiresAt, '2031-01-01T00:00:00.000Z');
  assert.equal(updated.status, 'active');

  // An older event than the last applied one cannot regress expiry/flags.
  fake.event = subscriptionEvent(
    'customer.subscription.updated',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1893456000 }] },
    },
    50,
  );
  const older = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(older.status, 200);
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.expiresAt,
    '2031-01-01T00:00:00.000Z',
  );

  fake.event = subscriptionEvent(
    'customer.subscription.updated',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'canceled',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    },
    200,
  );
  const canceled = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(canceled.status, 200);
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.status,
    'canceled',
  );
});

test('handleStripeWebhook customer.subscription.updated for an unknown unpaid subscription: 200, updated false', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe({
    event: subscriptionEvent('customer.subscription.updated', {
      id: 'sub_unknown',
      customer: 'cus_unknown',
      status: 'incomplete',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    }),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.updated, false);
  assert.equal(store.issued, 0);
});

test('handleStripeWebhook customer.subscription.deleted: cancels the license', async () => {
  const store = new FakeStore();
  store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe({
    event: subscriptionEvent(
      'customer.subscription.deleted',
      {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1893456000 }] },
      },
      300,
    ),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.updated, true);
  assert.equal(result.body.status, 'canceled');
  const beforeStale = store.findByStripeSubscriptionId('sub_test_1')!;
  assert.equal(beforeStale.status, 'canceled');

  // A stale subscription.updated delivered after deleted must not resurrect
  // the canceled license (#676).
  fake.event = subscriptionEvent(
    'customer.subscription.updated',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    },
    200,
  );
  const stale = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(stale.status, 200);
  const after = store.findByStripeSubscriptionId('sub_test_1')!;
  assert.equal(after.status, 'canceled');
  assert.equal(after.expiresAt, beforeStale.expiresAt);
});

test('handleStripeWebhook: a same-second deleted still cancels after a same-second updated (#1188)', async () => {
  const store = new FakeStore();
  store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe({
    event: subscriptionEvent(
      'customer.subscription.updated',
      {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'active',
        cancel_at_period_end: true,
        items: { data: [{ current_period_end: 1924992000 }] },
      },
      1700000000,
    ),
  });
  const updated = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.body.updated, true);
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.cancelAtPeriodEnd,
    true,
  );

  // Stripe emits the deletion in the same created second: it must still win.
  fake.event = subscriptionEvent(
    'customer.subscription.deleted',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'canceled',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    },
    1700000000,
  );
  const deleted = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.updated, true);
  assert.equal(deleted.body.status, 'canceled');
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.status,
    'canceled',
  );

  // A same-second active delivery after the cancellation cannot resurrect it.
  fake.event = subscriptionEvent(
    'customer.subscription.updated',
    {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1924992000 }] },
    },
    1700000000,
  );
  await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.status,
    'canceled',
  );
});

test('handleStripeWebhook with the REAL LicenseStore: deleted then stale updated stays canceled (#676)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LicenseStore } = await import('./license-store.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-stripe-stale-'));
  const store = new LicenseStore(path.join(dir, 'licenses.db'));
  try {
    const { key } = store.issue({
      stripeCustomerId: 'cus_test_1',
      stripeSubscriptionId: 'sub_test_1',
    });
    const fake = makeFakeStripe({
      event: subscriptionEvent(
        'customer.subscription.deleted',
        {
          id: 'sub_test_1',
          customer: 'cus_test_1',
          status: 'canceled',
          cancel_at_period_end: false,
          items: { data: [{ current_period_end: 1893456000 }] },
        },
        300,
      ),
    });
    await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      { client: fake.client },
    );
    fake.event = subscriptionEvent(
      'customer.subscription.updated',
      {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'active',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1924992000 }] },
      },
      200,
    );
    await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      { client: fake.client },
    );
    assert.equal(
      store.findByStripeSubscriptionId('sub_test_1')?.status,
      'canceled',
    );
    assert.equal(store.activate(key).valid, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleStripeWebhook checkout.session.completed: subscription.deleted delivered while retrieve is pending leaves the issued license canceled (#371)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LicenseStore } = await import('./license-store.ts');
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-stripe-race-del-'),
  );
  const store = new LicenseStore(path.join(dir, 'licenses.db'));
  try {
    const fake = makeFakeStripe({
      event: checkoutCompletedEvent({
        subscription: 'sub_race_del',
        customer: 'cus_race_del',
        email: 'race@example.com',
      }),
    });
    let releaseRetrieve!: (sub: StripeSubscriptionLike) => void;
    const pendingRetrieve = new Promise<StripeSubscriptionLike>((resolve) => {
      releaseRetrieve = resolve;
    });
    let started!: () => void;
    const retrieveStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    fake.client.subscriptions.retrieve = () => {
      started();
      return pendingRetrieve;
    };
    const sent: PurchaseEmailInput[] = [];
    const checkout = handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      {
        client: fake.client,
        sendEmail: async (input) => {
          sent.push(input);
        },
      },
    );
    await retrieveStarted;

    fake.event = subscriptionEvent(
      'customer.subscription.deleted',
      {
        id: 'sub_race_del',
        customer: 'cus_race_del',
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1893456000 }] },
      },
      500,
    );
    const deleted = await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      { client: fake.client },
    );
    assert.equal(deleted.status, 200);

    releaseRetrieve({
      id: 'sub_race_del',
      customer: 'cus_race_del',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1893456000 }] },
    });
    const issued = await checkout;
    assert.equal(issued.status, 200);
    const record = store.findByStripeSubscriptionId('sub_race_del');
    assert.ok(record);
    assert.equal(record.status, 'canceled');
    assert.equal(record.lastStripeEventCreated, 500);
    assert.equal(store.activate(sent[0].key).valid, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleStripeWebhook checkout.session.completed: subscription.updated→canceled delivered while retrieve is pending leaves the issued license canceled with the newer expiry (#371)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LicenseStore } = await import('./license-store.ts');
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-stripe-race-upd-'),
  );
  const store = new LicenseStore(path.join(dir, 'licenses.db'));
  try {
    const fake = makeFakeStripe({
      event: checkoutCompletedEvent({
        subscription: 'sub_race_upd',
        customer: 'cus_race_upd',
        email: 'race@example.com',
      }),
    });
    let releaseRetrieve!: (sub: StripeSubscriptionLike) => void;
    const pendingRetrieve = new Promise<StripeSubscriptionLike>((resolve) => {
      releaseRetrieve = resolve;
    });
    let started!: () => void;
    const retrieveStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    fake.client.subscriptions.retrieve = () => {
      started();
      return pendingRetrieve;
    };
    const checkout = handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      {
        client: fake.client,
        sendEmail: async () => {},
      },
    );
    await retrieveStarted;

    fake.event = subscriptionEvent(
      'customer.subscription.updated',
      {
        id: 'sub_race_upd',
        customer: 'cus_race_upd',
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [{ current_period_end: 1924992000 }] },
      },
      600,
    );
    const updated = await handleStripeWebhook(
      Buffer.from('{}'),
      'sig_valid',
      store,
      testConfig(),
      { client: fake.client },
    );
    assert.equal(updated.status, 200);

    releaseRetrieve({
      id: 'sub_race_upd',
      customer: 'cus_race_upd',
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1893456000 }] },
    });
    const issued = await checkout;
    assert.equal(issued.status, 200);
    const record = store.findByStripeSubscriptionId('sub_race_upd');
    assert.ok(record);
    assert.equal(record.status, 'canceled');
    assert.equal(record.expiresAt, '2031-01-01T00:00:00.000Z');
    assert.equal(record.lastStripeEventCreated, 600);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleStripeWebhook invoice.payment_failed: logged only, no license change', async () => {
  const store = new FakeStore();
  store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe({
    event: {
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: 'in_test_1',
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
        },
      },
    },
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.ignored, 'invoice.payment_failed');
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.status,
    'active',
  );
  assert.equal(store.issued, 1);
});

test('handleStripeWebhook: unknown events are acknowledged and ignored', async () => {
  const store = new FakeStore();
  const fake = makeFakeStripe({
    event: { type: 'customer.created', data: { object: { id: 'cus_test_1' } } },
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.ignored, 'customer.created');
});

test('handleStripeWebhook customer.subscription.updated: a legacy top-level current_period_end still updates expiry', async () => {
  const store = new FakeStore();
  store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe({
    event: subscriptionEvent('customer.subscription.updated', {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: 1924992000,
    }),
  });
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    testConfig(),
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.updated, true);
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')!.expiresAt,
    '2031-01-01T00:00:00.000Z',
  );
});

// #577: the webhook needs only the secret key and signing secret — a
// webhook-only deployment (PRICE_ID unset, checkout hosted elsewhere) must
// process events instead of 501 stripe_not_configured.
test('handleStripeWebhook processes events without STRIPE_PRICE_ID (#577)', async () => {
  const store = new FakeStore();
  store.issue({
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  });
  const fake = makeFakeStripe({
    event: subscriptionEvent('customer.subscription.deleted', {
      id: 'sub_test_1',
      customer: 'cus_test_1',
      status: 'canceled',
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1893456000 }] },
    }),
  });
  const webhookOnly: StripeConfig = { ...testConfig(), priceId: null };
  assert.equal(
    stripeIsConfigured(webhookOnly),
    false,
    'checkout config stays unconfigured',
  );
  assert.equal(stripeWebhookConfigured(webhookOnly), true);
  const result = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    webhookOnly,
    { client: fake.client },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.updated, true);
  assert.equal(
    store.findByStripeSubscriptionId('sub_test_1')?.status,
    'canceled',
  );

  // Missing either webhook requirement still 501s.
  const noKey: StripeConfig = { ...testConfig(), secretKey: null };
  const missing = await handleStripeWebhook(
    Buffer.from('{}'),
    'sig_valid',
    store.asLicenseStore(),
    noKey,
    { client: fake.client },
  );
  assert.equal(missing.status, 501);
  assert.equal(missing.body.error, 'stripe_not_configured');
});

test('handleStripeWebhook with the REAL Stripe client verifies a genuinely signed payload (no network)', async () => {
  // The fake client above proves the handler logic; this proves the real
  // SDK wiring: generateTestHeaderString signs the payload exactly the
  // way Stripe does, and constructEvent verifies it. The event type is
  // invoice.payment_failed, which needs no further Stripe API calls, so
  // no network is involved.
  const { default: Stripe } = await import('stripe');
  const realClient = new Stripe('sk_test_fake', {
    apiVersion: '2026-10-28.endive',
  });
  const payload = JSON.stringify({
    id: 'evt_test_1',
    type: 'invoice.payment_failed',
    data: {
      object: {
        id: 'in_test_1',
        customer: 'cus_test_1',
        subscription: 'sub_test_1',
      },
    },
  });
  const header = realClient.webhooks.generateTestHeaderString({
    payload,
    secret: 'whsec_test_fake',
  });
  const store = new FakeStore();
  const ok = await handleStripeWebhook(
    Buffer.from(payload),
    header,
    store.asLicenseStore(),
    testConfig(),
    { client: realClient },
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ignored, 'invoice.payment_failed');
  const tampered = await handleStripeWebhook(
    Buffer.from(payload),
    't=1,v1=deadbeef',
    store.asLicenseStore(),
    testConfig(),
    { client: realClient },
  );
  assert.equal(tampered.status, 400);
  assert.equal(tampered.body.error, 'invalid_signature');
});

test('mapSubscriptionStatus: only terminal states flip the license', () => {
  assert.equal(mapSubscriptionStatus('active'), 'active');
  assert.equal(mapSubscriptionStatus('trialing'), 'active');
  assert.equal(mapSubscriptionStatus('past_due'), 'active');
  assert.equal(mapSubscriptionStatus('unpaid'), 'active');
  assert.equal(mapSubscriptionStatus('incomplete'), 'active');
  assert.equal(mapSubscriptionStatus('paused'), 'active');
  assert.equal(mapSubscriptionStatus('canceled'), 'canceled');
  assert.equal(mapSubscriptionStatus('incomplete_expired'), 'expired');
  assert.equal(mapSubscriptionStatus(null), 'active');
});
