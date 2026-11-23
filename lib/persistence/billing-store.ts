import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';
import type { Queryable } from '@openmaic/storage/document/pg';

/**
 * Purchases and subscriptions: the tables the store orders and the payment
 * settlement writes.
 *
 * - `billing_orders` — one row per checkout, created before the buyer leaves
 *   for the checkout. The Pancake notification settles it by trade number;
 *   `settle_status` guards one grant per order (the wallet grant itself is
 *   additionally idempotent by idempotency key). `credited` is the remaining
 *   value deducted from the price at checkout time (plan upgrade proration).
 * - `billing_subscriptions` — the buyer's current plan window, upserted at
 *   settlement; drives the plan card, the entitlement read's plan tier and
 *   the renewal/expiry arithmetic. One row per account.
 *
 * Amounts are integer fen. Account ids are the `acct:<uuid>` owner ids, lower
 * cased, the same namespace the wallets use. No table references
 * `billing_*` — the wallet is provisioned lazily and independently.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS billing_orders (
  trade_no       TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL,
  kind           TEXT NOT NULL,
  item           TEXT NOT NULL,
  months         INTEGER NOT NULL DEFAULT 0,
  amount         INTEGER NOT NULL,
  credited       INTEGER NOT NULL DEFAULT 0,
  credits        INTEGER NOT NULL,
  currency       TEXT NOT NULL DEFAULT 'CNY',
  status         TEXT NOT NULL DEFAULT 'pending',
  session_id     TEXT,
  buyer_identity TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at        TIMESTAMPTZ,
  settle_status  TEXT NOT NULL DEFAULT 'unsettled',
  CONSTRAINT billing_orders_kind_known CHECK (kind IN ('plan','pack')),
  CONSTRAINT billing_orders_status_known CHECK (status IN ('pending','paid','failed')),
  CONSTRAINT billing_orders_settle_known CHECK (settle_status IN ('unsettled','settled')),
  CONSTRAINT billing_orders_amount_nonnegative CHECK (amount >= 0),
  CONSTRAINT billing_orders_credits_positive CHECK (credits > 0)
);

CREATE INDEX IF NOT EXISTS billing_orders_account_idx
  ON billing_orders (account_id, created_at);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  account_id  TEXT PRIMARY KEY,
  plan        TEXT NOT NULL,
  cycle       TEXT,
  started_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT billing_subscriptions_cycle_known CHECK (cycle IS NULL OR cycle IN ('m','y'))
);
`;

export const BILLING_STORE_MIGRATIONS: SchemaMigrationSet = {
  store: 'billing-store',
  migrations: [{ version: 1, name: 'baseline', up: SCHEMA, transaction: false }],
};

export async function ensureBillingStoreSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, BILLING_STORE_MIGRATIONS);
}
