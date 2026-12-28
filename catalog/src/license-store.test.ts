import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hashKey, LicenseStore, type LicenseRecord } from './license-store.ts';

function tmpStore(): { store: LicenseStore; dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-licenses-'));
  const file = path.join(dir, 'licenses.db');
  return { store: new LicenseStore(file), dir, file };
}

/** Read the audit trail straight from the SQLite file (test-only access). */
function auditEvents(
  file: string,
): Array<{ key_hash: string; event: string; detail: string | null }> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare('SELECT key_hash, event, detail FROM license_events ORDER BY id')
      .all() as Array<{
      key_hash: string;
      event: string;
      detail: string | null;
    }>;
  } finally {
    db.close();
  }
}

test('issue → activate returns a valid annual license', () => {
  const { store } = tmpStore();
  const { key } = store.issue();
  assert.match(key, /^lp_/);
  const a = store.activate(key);
  assert.equal(a.valid, true);
  assert.equal(a.plan, 'annual');
  assert.equal(a.status, 'active');
  assert.ok(Date.parse(a.expiresAt!) > Date.now());
});

test('unknown key → unknown_key, expired → expired, canceled → canceled', () => {
  const { store } = tmpStore();
  assert.deepEqual(store.activate('lp_nope'), {
    valid: false,
    plan: null,
    status: null,
    expiresAt: null,
    reason: 'unknown_key',
  });
  store.insertForTest('lp_expired', {
    plan: 'annual',
    status: 'active',
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    createdAt: new Date().toISOString(),
  });
  assert.equal(store.activate('lp_expired').reason, 'expired');
  assert.equal(store.activate('lp_expired').valid, false);
  const { key } = store.issue();
  assert.equal(store.setStatus(key, 'canceled'), true);
  assert.equal(store.activate(key).reason, 'canceled');
});

test('an unparseable expires_at fails closed instead of never expiring (#416)', () => {
  const { store } = tmpStore();
  for (const [i, expiresAt] of ['unknown', '', '2027-13-45'].entries()) {
    const key = `lp_bad_${i}`;
    store.insertForTest(key, {
      plan: 'annual',
      status: 'active',
      expiresAt,
      createdAt: new Date().toISOString(),
    });
    assert.equal(Number.isNaN(Date.parse(expiresAt)), true);
    const a = store.activate(key);
    assert.equal(a.valid, false);
    assert.equal(a.reason, 'expired');
    assert.equal(store.check(key).valid, false);
  }
  const good = new Date(Date.now() + 60_000).toISOString();
  store.insertForTest('lp_good', {
    plan: 'annual',
    status: 'active',
    expiresAt: good,
    createdAt: new Date().toISOString(),
  });
  assert.equal(store.activate('lp_good').valid, true);
});

test('check() returns a LicenseStatus with checkedAtMs', () => {
  const { store } = tmpStore();
  const { key } = store.issue();
  const s = store.check(key);
  assert.equal(s.valid, true);
  assert.equal(s.plan, 'annual');
  assert.equal(typeof s.checkedAtMs, 'number');
  const unknown = store.check('lp_nope');
  assert.equal(unknown.valid, false);
  assert.equal(unknown.reason, 'unknown_key');
});

test('check() reflects cancelAtPeriodEnd', () => {
  const { store } = tmpStore();
  const { key } = store.issue();
  assert.equal(store.check(key).cancelAtPeriodEnd, undefined);
  const sub = 'sub_cancel_test';
  const issued = store.issue({
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: sub,
  });
  assert.equal(
    store.updateBySubscription(sub, { cancelAtPeriodEnd: true }),
    true,
  );
  assert.equal(store.check(issued.key).cancelAtPeriodEnd, true);
  assert.equal(store.check(issued.key).valid, true);
});

test('the store file never contains a plaintext key (hashes only)', () => {
  const { store, file } = tmpStore();
  const { key } = store.issue();
  const raw = fs.readFileSync(file);
  assert.equal(raw.includes(Buffer.from(key, 'utf8')), false);
  assert.equal(raw.includes(Buffer.from('lp_', 'utf8')), false);
  // …but the hash is there.
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT key_hash FROM licenses').get() as {
      key_hash: string;
    };
    assert.equal(row.key_hash, hashKey(key));
  } finally {
    db.close();
  }
});

test('store reloads from disk (issue in one instance, activate in another)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-licenses-'));
  const file = path.join(dir, 'licenses.db');
  const { key } = new LicenseStore(file).issue();
  assert.equal(new LicenseStore(file).activate(key).valid, true);
});

test('opening a legacy JSON store refuses with a migration hint, file untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-licenses-'));
  const file = path.join(dir, 'licenses.json');
  const legacy: LicenseRecord[] = [
    {
      keyHash: 'deadbeef',
      plan: 'annual',
      status: 'active',
      expiresAt: new Date(Date.now() + 1000).toISOString(),
      createdAt: new Date().toISOString(),
    },
  ];
  fs.writeFileSync(file, JSON.stringify(legacy, null, 2));
  assert.throws(
    () => new LicenseStore(file),
    /legacy JSON store.*migrate-licenses/i,
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy);
});

test('issue records an audit event; setStatus appends cancel/activate events', () => {
  const { store, file } = tmpStore();
  const { key, record } = store.issue();
  assert.deepEqual(
    auditEvents(file).map((e) => e.event),
    ['issue'],
  );
  assert.equal(store.setStatus(key, 'canceled'), true);
  assert.equal(store.setStatus('lp_nope', 'canceled'), false);
  assert.equal(store.setStatus(key, 'active'), true);
  assert.deepEqual(
    auditEvents(file).map((e) => [e.event, e.key_hash]),
    [
      ['issue', record.keyHash],
      ['cancel', record.keyHash],
      ['activate', record.keyHash],
    ],
  );
  // activate()/check() are read-only validations: no audit rows for them.
  store.activate(key);
  store.check(key);
  assert.equal(auditEvents(file).length, 3);
});

test('findByStripeSubscriptionId / findByStripeCustomerId round-trip', () => {
  const { store } = tmpStore();
  assert.equal(store.findByStripeSubscriptionId('sub_nope'), null);
  assert.equal(store.findByStripeCustomerId('cus_nope'), null);
  const first = store.issue({
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: 'sub_1',
  });
  const second = store.issue({
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: 'sub_2',
  });
  assert.equal(
    store.findByStripeSubscriptionId('sub_1')?.keyHash,
    first.record.keyHash,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_2')?.keyHash,
    second.record.keyHash,
  );
  // Same customer, two subscriptions: the most recently created wins.
  assert.equal(
    store.findByStripeCustomerId('cus_1')?.keyHash,
    second.record.keyHash,
  );
});

test('updateBySubscription patches status/expiry/cancel flag and audits', () => {
  const { store, file } = tmpStore();
  const { key, record } = store.issue({
    stripeCustomerId: 'cus_9',
    stripeSubscriptionId: 'sub_9',
  });
  assert.equal(
    store.updateBySubscription('sub_nope', { status: 'canceled' }),
    false,
  );
  const newExpiry = new Date(
    Date.now() + 30 * 24 * 60 * 60 * 1000,
  ).toISOString();
  assert.equal(
    store.updateBySubscription('sub_9', {
      status: 'canceled',
      cancelAtPeriodEnd: true,
      expiresAt: newExpiry,
    }),
    true,
  );
  const updated = store.findByStripeSubscriptionId('sub_9')!;
  assert.equal(updated.status, 'canceled');
  assert.equal(updated.cancelAtPeriodEnd, true);
  assert.equal(updated.expiresAt, newExpiry);
  assert.equal(store.activate(key).reason, 'canceled');
  const events = auditEvents(file).filter((e) => e.key_hash === record.keyHash);
  assert.deepEqual(
    events.map((e) => e.event),
    ['issue', 'cancel'],
  );
  assert.match(events[1].detail ?? '', /"status":"canceled"/);
  // Empty patch on a matching subscription is a no-op that still returns true.
  assert.equal(store.updateBySubscription('sub_9', {}), true);
  assert.equal(auditEvents(file).length, 2);
});

test('updateBySubscription audits update, not activate, when status is unchanged', () => {
  const { store, file } = tmpStore();
  const { record } = store.issue({
    stripeCustomerId: 'cus_10',
    stripeSubscriptionId: 'sub_10',
  });
  assert.equal(store.findByStripeSubscriptionId('sub_10')!.status, 'active');
  assert.equal(
    store.updateBySubscription('sub_10', {
      status: 'active',
      cancelAtPeriodEnd: true,
    }),
    true,
  );
  let events = auditEvents(file).filter((e) => e.key_hash === record.keyHash);
  assert.deepEqual(
    events.map((e) => e.event),
    ['issue', 'update'],
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_10')!.cancelAtPeriodEnd,
    true,
  );
  // A real status transition still audits the transition event.
  assert.equal(
    store.updateBySubscription('sub_10', { status: 'canceled' }),
    true,
  );
  events = auditEvents(file).filter((e) => e.key_hash === record.keyHash);
  assert.deepEqual(
    events.map((e) => e.event),
    ['issue', 'update', 'cancel'],
  );
});

test('updateBySubscription: terminal states cannot be resurrected and stale events are ignored (#676)', () => {
  const { store } = tmpStore();
  const { key, record } = store.issue({
    stripeCustomerId: 'cus_11',
    stripeSubscriptionId: 'sub_11',
  });
  assert.equal(
    store.updateBySubscription('sub_11', {
      status: 'active',
      eventCreated: 100,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_11')!.lastStripeEventCreated,
    100,
  );
  // Out-of-order older event does not regress expiry or cancel flag.
  assert.equal(
    store.updateBySubscription('sub_11', {
      status: 'active',
      cancelAtPeriodEnd: true,
      eventCreated: 50,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_11')!.cancelAtPeriodEnd,
    undefined,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_11')!.lastStripeEventCreated,
    100,
  );

  // Cancel is terminal: a later active patch cannot resurrect it.
  assert.equal(
    store.updateBySubscription('sub_11', {
      status: 'canceled',
      eventCreated: 200,
    }),
    true,
  );
  assert.equal(
    store.updateBySubscription('sub_11', {
      status: 'active',
      expiresAt: '2031-01-01T00:00:00.000Z',
      eventCreated: 300,
    }),
    true,
  );
  const rec = store.findByStripeSubscriptionId('sub_11')!;
  assert.equal(rec.status, 'canceled');
  assert.equal(store.activate(key).valid, false);
  assert.notEqual(rec.expiresAt, '2031-01-01T00:00:00.000Z');
  // A refunded license is terminal too.
  store.insertForTest('lp_refunded', {
    plan: 'annual',
    status: 'refunded',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    stripeSubscriptionId: 'sub_refunded',
  });
  assert.equal(
    store.updateBySubscription('sub_refunded', {
      status: 'active',
      eventCreated: 1,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_refunded')!.status,
    'refunded',
  );
  // Non-terminal past_due/incomplete (mapped to active) updates still apply.
  store.issue({ stripeCustomerId: 'cus_12', stripeSubscriptionId: 'sub_12' });
  assert.equal(
    store.updateBySubscription('sub_12', {
      status: 'active',
      expiresAt: '2030-01-01T00:00:00.000Z',
      eventCreated: 20,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_12')!.expiresAt,
    '2030-01-01T00:00:00.000Z',
  );
  assert.ok(record.keyHash);
});

test('updateBySubscription: a same-second canceled still applies after a same-second active update (#1188)', () => {
  const { store } = tmpStore();
  const { key } = store.issue({
    stripeCustomerId: 'cus_1188',
    stripeSubscriptionId: 'sub_1188',
  });
  // customer.subscription.updated: active, cancel at period end, second T.
  assert.equal(
    store.updateBySubscription('sub_1188', {
      status: 'active',
      cancelAtPeriodEnd: true,
      eventCreated: 1700000000,
    }),
    true,
  );
  // customer.subscription.deleted arrives in the same created second:
  // it must still cancel the license, not be silently dropped.
  assert.equal(
    store.updateBySubscription('sub_1188', {
      status: 'canceled',
      eventCreated: 1700000000,
    }),
    true,
  );
  const rec = store.findByStripeSubscriptionId('sub_1188')!;
  assert.equal(rec.status, 'canceled');
  assert.equal(rec.lastStripeEventCreated, 1700000000);
  assert.equal(store.activate(key).valid, false);
  // A same-second active delivery after the cancellation cannot revive it.
  assert.equal(
    store.updateBySubscription('sub_1188', {
      status: 'active',
      eventCreated: 1700000000,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_1188')!.status,
    'canceled',
  );
  // A non-terminal same-second tie still cannot regress stored fields.
  store.issue({
    stripeCustomerId: 'cus_1189',
    stripeSubscriptionId: 'sub_1189',
  });
  store.updateBySubscription('sub_1189', {
    status: 'active',
    cancelAtPeriodEnd: true,
    eventCreated: 1700000000,
  });
  assert.equal(
    store.updateBySubscription('sub_1189', {
      status: 'active',
      cancelAtPeriodEnd: false,
      eventCreated: 1700000000,
    }),
    true,
  );
  assert.equal(
    store.findByStripeSubscriptionId('sub_1189')!.cancelAtPeriodEnd,
    true,
  );
});

test('pending subscription patches: a same-second cancellation wins the tie when the license is issued (#1188)', () => {
  const { store, dir } = tmpStore();
  try {
    // Both webhook events land before the checkout issues the license.
    assert.equal(
      store.updateBySubscription('sub_pend_1188', {
        status: 'active',
        cancelAtPeriodEnd: true,
        eventCreated: 1700000000,
      }),
      false,
    );
    assert.equal(
      store.updateBySubscription('sub_pend_1188', {
        status: 'canceled',
        eventCreated: 1700000000,
      }),
      false,
    );
    const { key, record } = store.issue({
      stripeCustomerId: 'cus_pend_1188',
      stripeSubscriptionId: 'sub_pend_1188',
    });
    assert.equal(record.status, 'canceled');
    assert.equal(record.lastStripeEventCreated, 1700000000);
    assert.equal(store.activate(key).valid, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pending subscription patches persist across reopen and apply when issue() creates the license (#371)', () => {
  const { store, dir, file } = tmpStore();
  try {
    // No license yet: the patch is held for the in-flight checkout issuance.
    assert.equal(
      store.updateBySubscription('sub_pending', {
        status: 'canceled',
        eventCreated: 20,
      }),
      false,
    );
    // A stale active update cannot revive the pending cancellation.
    assert.equal(
      store.updateBySubscription('sub_pending', {
        status: 'active',
        expiresAt: '2031-01-01T00:00:00.000Z',
        eventCreated: 10,
      }),
      false,
    );
    store.close();

    const reopened = new LicenseStore(file);
    try {
      const { key, record } = reopened.issue({
        stripeCustomerId: 'cus_pending',
        stripeSubscriptionId: 'sub_pending',
      });
      assert.equal(record.status, 'canceled');
      assert.equal(record.lastStripeEventCreated, 20);
      assert.equal(reopened.activate(key).valid, false);
      const events = auditEvents(file).filter(
        (e) => e.key_hash === record.keyHash,
      );
      assert.deepEqual(
        events.map((e) => e.event),
        ['issue', 'cancel'],
      );
      // The pending patch was consumed; later updates now hit the license.
      assert.equal(
        reopened.updateBySubscription('sub_pending', {
          status: 'active',
          eventCreated: 30,
        }),
        true,
      );
      assert.equal(
        reopened.findByStripeSubscriptionId('sub_pending')!.status,
        'canceled',
      );
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('opens a pre-watermark licenses table and backfills the new column (#676)', () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-licenses-legacy-'),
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
    CREATE TABLE license_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_hash TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
    );
    INSERT INTO licenses (key_hash, plan, status, expires_at, created_at, stripe_subscription_id)
    VALUES ('oldhash', 'annual', 'active', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'sub_old');
  `);
  legacy.close();
  const store = new LicenseStore(file);
  try {
    assert.equal(
      store.findByStripeSubscriptionId('sub_old')?.lastStripeEventCreated,
      undefined,
    );
    assert.equal(
      store.updateBySubscription('sub_old', {
        status: 'active',
        eventCreated: 42,
      }),
      true,
    );
    assert.equal(
      store.findByStripeSubscriptionId('sub_old')?.lastStripeEventCreated,
      42,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('opens a store with legacy duplicate stripe_subscription_id rows and enforces uniqueness (#146)', () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-licenses-dups-'),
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
  const expiry = '2030-01-01T00:00:00.000Z';
  const created = '2026-01-01T00:00:00.000Z';
  insert.run(
    hashKey('lp_dup_first'),
    'annual',
    'active',
    expiry,
    created,
    'sub_dup',
  );
  insert.run(
    hashKey('lp_dup_second'),
    'annual',
    'active',
    expiry,
    created,
    'sub_dup',
  );
  insert.run(
    hashKey('lp_other'),
    'annual',
    'active',
    expiry,
    created,
    'sub_other',
  );
  insert.run(hashKey('lp_no_sub_1'), 'annual', 'active', expiry, created, null);
  insert.run(hashKey('lp_no_sub_2'), 'annual', 'active', expiry, created, null);
  legacy.close();

  const store = new LicenseStore(file);
  try {
    assert.equal(
      store.size,
      4,
      'duplicate subscription rows collapsed; null subscription rows kept',
    );
    assert.equal(store.find('lp_dup_first')?.status, 'active');
    assert.equal(store.find('lp_dup_second'), null);
    assert.equal(store.find('lp_other')?.status, 'active');
    assert.ok(store.find('lp_no_sub_1'));
    assert.ok(store.find('lp_no_sub_2'));
  } finally {
    store.close();
  }
  const raw = new DatabaseSync(file);
  try {
    assert.throws(
      () =>
        raw
          .prepare(
            'INSERT INTO licenses (key_hash, plan, status, expires_at, created_at, stripe_subscription_id) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            'dup_after_open',
            'annual',
            'active',
            expiry,
            created,
            'sub_dup',
          ),
      /UNIQUE constraint failed/i,
    );
    raw
      .prepare(
        'INSERT INTO licenses (key_hash, plan, status, expires_at, created_at, stripe_subscription_id) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('no_sub_after_open', 'annual', 'active', expiry, created, null);
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('size counts stored licenses', () => {
  const { store } = tmpStore();
  assert.equal(store.size, 0);
  store.issue();
  store.issue();
  assert.equal(store.size, 2);
});
