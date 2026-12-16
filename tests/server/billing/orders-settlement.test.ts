/**
 * Purchase orders and Pancake settlement on PostgreSQL (via PGlite): the
 * pending order a checkout writes, the signature-verified notification that
 * settles it exactly once, the wallet grant and subscription window it
 * produces, and the refusals an inconsistent notification meets.
 *
 * `settlePancakeEvent` takes the caller's pool directly, so one PGlite per
 * test stands in for it and every assertion reads committed state. The
 * Pancake HTTP/signature layer itself is not exercised here (no network):
 * the tests call settlement the way the webhook does, after its
 * signature check has passed, and `pancakeConfig` is stubbed to a fixed
 * store/mode so notifications match without credentials.
 */
import { generateKeyPairSync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PgBillingStore, ensureBillingSchema } from '@openmaic/storage/billing/pg';
import type { Queryable } from '@openmaic/storage/document/pg';

import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import { ensureBillingStoreSchema } from '@/lib/persistence/billing-store';
import type { PancakeEvent } from '@/lib/server/billing/orders';
import { buyerIdentity, readSubscription, settlePancakeEvent } from '@/lib/server/billing/orders';

const ACCOUNT = 'acct:11111111-2222-4333-8444-555555555555';
const ACCOUNT_B = 'acct:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const STORE = 'STO_test_store';
const TRADE = 'omtest0000000000000000000001';
let db: PGlite;
let billing: PgBillingStore;

function orderRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    trade_no: TRADE,
    account_id: ACCOUNT,
    kind: 'pack',
    item: 'pack500',
    months: 0,
    amount: 1500,
    credited: 0,
    credits: 500,
    currency: 'CNY',
    status: 'pending',
    buyer_identity: buyerIdentity(ACCOUNT),
    settle_status: 'unsettled',
    ...overrides,
  };
}

async function insertOrder(overrides: Record<string, unknown> = {}): Promise<void> {
  const row = orderRow(overrides);
  await db.query(
    `INSERT INTO billing_orders
       (trade_no, account_id, kind, item, months, amount, credited, credits, currency,
        status, buyer_identity, settle_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.trade_no,
      row.account_id,
      row.kind,
      row.item,
      row.months,
      row.amount,
      row.credited,
      row.credits,
      row.currency,
      row.status,
      row.buyer_identity,
      row.settle_status,
    ],
  );
}

function completedEvent(overrides: Record<string, unknown> = {}): PancakeEvent {
  return {
    eventType: 'order.completed',
    storeId: STORE,
    mode: 'prod',
    data: {
      orderId: 'WO_1',
      orderMerchantExternalId: TRADE,
      merchantProvidedBuyerIdentity: buyerIdentity(ACCOUNT),
      currency: 'CNY',
      paymentMethod: 'wechatpay',
      ...overrides,
    },
  };
}

/**
 * The settlement functions take the app's pool (`ConnectableQueryable`);
 * PGlite stands in for it, with a `connect` that pins the adapter to the
 * database itself (its one session) and a no-op release.
 */
function poolOf(database: PGlite): ConnectableQueryable {
  (database as unknown as { connect: () => Promise<unknown> }).connect = async () => {
    Object.assign(database, { release: () => {} });
    return database;
  };
  return database as unknown as ConnectableQueryable;
}

async function orderState(tradeNo: string) {
  const result = await db.query<{
    status: string;
    settle_status: string;
    paid_at: string | Date | null;
  }>('SELECT status, settle_status, paid_at FROM billing_orders WHERE trade_no = $1', [tradeNo]);
  return result.rows[0] ?? null;
}

async function balance(accountId: string): Promise<number> {
  const wallet = await billing.getWallet(accountId);
  return wallet?.balance ?? 0;
}

// The config parser requires a valid key. Keep the test pair in memory.
const TEST_RSA_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  })
  .toString();

beforeEach(async () => {
  vi.stubEnv('WAFFO_PANCAKE_MERCHANT_ID', 'MER_test');
  vi.stubEnv('WAFFO_PANCAKE_PRIVATE_KEY', TEST_RSA_PEM);
  vi.stubEnv('WAFFO_PANCAKE_STORE_ID', STORE);
  vi.stubEnv('WAFFO_PANCAKE_PRODUCT_ID', 'PROD_test');
  vi.stubEnv('WAFFO_PANCAKE_MODE', 'prod');
  db = new PGlite();
  await db.waitReady;
  await ensureBillingStoreSchema(db);
  await ensureBillingSchema(db);
  billing = new PgBillingStore(db, { withTransaction: (body) => body(db as Queryable) });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.close();
});

describe('pancake settlement (PostgreSQL)', () => {
  it('grants a paid pack exactly once and marks the order paid', async () => {
    await insertOrder();
    expect(await settlePancakeEvent(poolOf(db), completedEvent())).toBe('paid');
    expect(await balance(ACCOUNT)).toBe(500);
    expect((await orderState(TRADE))?.status).toBe('paid');
    expect((await orderState(TRADE))?.settle_status).toBe('settled');
    expect((await orderState(TRADE))?.paid_at).not.toBeNull();

    // The retry Pancake sends for the same notification grants nothing more.
    expect(await settlePancakeEvent(poolOf(db), completedEvent())).toBe('paid');
    expect(await balance(ACCOUNT)).toBe(500);
  });

  it('grants a plan: credits to the wallet and a subscription window', async () => {
    await insertOrder({
      kind: 'plan',
      item: 'basic',
      months: 1,
      credits: 2000,
    });
    const before = Date.now();
    expect(await settlePancakeEvent(poolOf(db), completedEvent())).toBe('paid');
    expect(await balance(ACCOUNT)).toBe(2000);
    const sub = await readSubscription(db, ACCOUNT);
    expect(sub.plan).toBe('basic');
    expect(sub.cycle).toBe('m');
    expect(sub.expiresAt).not.toBeNull();
    // One month, month-end aligned: within a day of the boundary arithmetic.
    const months = (sub.expiresAt! - before) / (1000 * 60 * 60 * 24 * 31);
    expect(months).toBeGreaterThan(0.9);
    expect(months).toBeLessThan(1.1);
  });

  it('renews the same plan from its expiry, not from settlement time', async () => {
    const expires = new Date(Date.now() + 10 * 86_400_000);
    await db.query(
      `INSERT INTO billing_subscriptions (account_id, plan, cycle, started_at, expires_at)
       VALUES ($1, 'basic', 'm', $2, $3)`,
      [ACCOUNT, new Date(Date.now() - 20 * 86_400_000), expires],
    );
    await insertOrder({ kind: 'plan', item: 'basic', months: 1, credits: 2000 });
    await settlePancakeEvent(poolOf(db), completedEvent());
    const sub = await readSubscription(db, ACCOUNT);
    const renewed = sub.expiresAt! - expires.getTime();
    // About one month added on top of the old expiry.
    expect(renewed / 86_400_000).toBeGreaterThan(27);
    expect(renewed / 86_400_000).toBeLessThan(32);
  });

  it('ignores notifications of another store, mode, or type', async () => {
    await insertOrder();
    for (const event of [
      { ...completedEvent(), storeId: 'STO_other' },
      { ...completedEvent(), mode: 'test' },
      { ...completedEvent(), eventType: 'order.refunded' },
    ]) {
      expect(await settlePancakeEvent(poolOf(db), event)).toBe('ignored');
    }
    expect(await balance(ACCOUNT)).toBe(0);
    expect((await orderState(TRADE))?.status).toBe('pending');
  });

  it('ignores a notification whose buyer identity disagrees with the order', async () => {
    await insertOrder();
    expect(
      await settlePancakeEvent(
        poolOf(db),
        completedEvent({ merchantProvidedBuyerIdentity: buyerIdentity(ACCOUNT_B) }),
      ),
    ).toBe('ignored');
    expect(await balance(ACCOUNT)).toBe(0);
    expect((await orderState(TRADE))?.status).toBe('pending');
  });

  it('ignores a notification for an order that does not exist', async () => {
    expect(await settlePancakeEvent(poolOf(db), completedEvent())).toBe('ignored');
    expect(await balance(ACCOUNT)).toBe(0);
  });

  it('answers paid for an already-paid order without granting again', async () => {
    await insertOrder({ status: 'paid', settle_status: 'settled' });
    expect(await settlePancakeEvent(poolOf(db), completedEvent())).toBe('paid');
    expect(await balance(ACCOUNT)).toBe(0);
  });

  it('throws (so the webhook retries) when the grant faults, leaving nothing settled', async () => {
    await insertOrder();
    // Sabotage the wallet grant: drop the wallet table out from under it.
    await db.query('DROP TABLE billing_wallets');
    await expect(settlePancakeEvent(poolOf(db), completedEvent())).rejects.toThrow();
    // The guarded flip rolled back with the fault: the order is still unsettleable.
    expect((await orderState(TRADE))?.settle_status).toBe('unsettled');
    expect((await orderState(TRADE))?.status).toBe('pending');
  });

  it('credits land with an idempotency key of the trade number', async () => {
    await insertOrder();
    await settlePancakeEvent(poolOf(db), completedEvent());
    const entries = await db.query<{ reference: string }>(
      "SELECT reference FROM billing_ledger_entries WHERE account_id = $1 AND kind = 'grant'",
      [ACCOUNT],
    );
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]!.reference).toContain(TRADE);
  });
});
