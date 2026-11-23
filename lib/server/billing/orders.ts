/**
 * Purchase orders and payment settlement over the Pancake checkout, with the
 * wallet as the only credit authority.
 *
 * The flow, matching the ipaper reference implementation:
 *
 * 1. **Checkout** ({@link startCheckout}): the server prices the intent
 *    ({@link checkoutPrice} — the client never sends an amount), inserts a
 *    `pending` `billing_orders` row keyed by a fresh trade number, then asks
 *    Pancake for a checkout session. The session carries the order's trade
 *    number (`orderMerchantExternalId`), the buyer identity, the price
 *    snapshot, and the success URL. A Pancake fault marks the order `failed`.
 *
 * 2. **Settlement** ({@link settlePancakeEvent}): only a signature-verified
 *    `order.completed` notification from the configured store and mode
 *    grants anything — a redirect back from the checkout never does. The
 *    handler re-checks order/buyer/currency agreement, then, in one
 *    transaction: flips `settle_status` (guarded `UPDATE … WHERE
 *    settle_status = 'unsettled'`, so concurrent notifications settle once),
 *    grants the credits with an idempotency key of the trade number
 *    (`grantCredits` answers a repeat), upserts the subscription window for
 *    a plan, and marks the order `paid`. A fault rolls the whole batch back
 *    and the webhook answers 500 so Pancake retries.
 *
 * 3. **Status** ({@link checkoutStatus}): the browser polls its own order
 *    after returning from the checkout; settlement is the notification's
 *    job, never the poll's.
 *
 * Credits, prices and windows live in `./products`; the tables in
 * `lib/persistence/billing-store.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';

import { isBillingAccountId, PgBillingStore } from '@openmaic/storage';
import type { Queryable, WithTransaction } from '@openmaic/storage/runtime/pg';
import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

import {
  CURRENCY,
  PACKS,
  PLANS,
  checkoutPrice,
  cycleMonths,
  planChange,
  type PurchaseIntent,
  type SubscriptionState,
  type Cycle,
  type PlanId,
} from './products';
import { pancakeConfig, pancakePost, type PancakeConfig } from './pancake';

const SESSION_TTL_SECONDS = 45 * 60;
const TOKEN_PATH = '/v1/actions/auth/issue-session-token';
const SESSION_PATH = '/v1/actions/checkout/create-session';

/** The buyer identifier bound to the checkout session and echoed by the notification. */
export const buyerIdentity = (accountId: string) => `openmaic-user-${accountId}`;

interface OrderRow extends Record<string, unknown> {
  trade_no: string;
  account_id: string;
  kind: 'plan' | 'pack';
  item: string;
  months: number;
  amount: number;
  credited: number;
  credits: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed';
  buyer_identity: string;
  settle_status: 'unsettled' | 'settled';
}

/** The buyer's current subscription window, or the free state. */
export async function readSubscription(
  queryable: Queryable,
  accountId: string,
): Promise<SubscriptionState> {
  const result = await queryable.query<{
    plan: PlanId;
    cycle: Cycle | null;
    started_at: string | Date;
    expires_at: string | Date;
  }>(
    `SELECT plan, cycle, started_at, expires_at
       FROM billing_subscriptions
      WHERE account_id = $1
        AND expires_at > now()`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return { plan: 'free', cycle: null, startedAt: null, expiresAt: null };
  const startedAt = row.started_at instanceof Date ? row.started_at : new Date(row.started_at);
  const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  return {
    plan: row.plan,
    cycle: row.cycle,
    startedAt: startedAt.getTime(),
    expiresAt: expiresAt.getTime(),
  };
}

/**
 * Create a pending order and a Pancake checkout session; answer the trade
 * number and the checkout URL. Priced entirely server-side.
 */
export async function startCheckout(
  pool: ConnectableQueryable,
  accountId: string,
  intent: PurchaseIntent,
  origin: string,
): Promise<{ tradeNo: string; url: string }> {
  if (!isBillingAccountId(accountId)) {
    throw new Error(`startCheckout needs an acct:<uuid> account, got ${JSON.stringify(accountId)}`);
  }
  accountId = accountId.toLowerCase();
  const config: PancakeConfig = pancakeConfig();
  const withTransaction = nodePostgresTransaction(pool as never);
  const sub = await withTransaction(async (tx) => readSubscription(tx, accountId));
  const priced = checkoutPrice(intent, sub, Date.now());
  const tradeNo = `om${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;
  const credits = intent.kind === 'pack' ? PACKS[intent.pack].credits : PLANS[intent.plan].credits;
  const identity = buyerIdentity(accountId);

  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO billing_orders
         (trade_no, account_id, kind, item, months, amount, credited, credits, currency,
          status, buyer_identity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10)`,
      [
        tradeNo,
        accountId,
        priced.kind,
        priced.item,
        priced.months,
        priced.amount,
        priced.credited,
        credits,
        CURRENCY,
        identity,
      ],
    );
  });

  const idempotencyKey = (path: string) =>
    createHash('sha256').update(`${config.merchantId}:${path}:${tradeNo}`).digest('hex');
  try {
    const [token, session] = await Promise.all([
      pancakePost<{ token?: string }>(
        TOKEN_PATH,
        { productId: config.productId, buyerIdentity: identity },
        idempotencyKey(TOKEN_PATH),
        config,
      ),
      pancakePost<{ sessionId?: string; checkoutUrl?: string }>(
        SESSION_PATH,
        {
          productId: config.productId,
          currency: CURRENCY,
          priceSnapshot: { amount: (priced.amount / 100).toFixed(2), taxCategory: 'saas' },
          successUrl: `${origin}/account?billing=paid&trade=${tradeNo}`,
          expiresInSeconds: SESSION_TTL_SECONDS,
          orderMerchantExternalId: tradeNo,
          metadata: {
            app: 'openmaic',
            kind: priced.kind,
            item: priced.item,
            months: String(priced.months),
            credits: String(credits),
          },
        },
        idempotencyKey(SESSION_PATH),
        config,
      ),
    ]);
    if (!token?.token || !session?.sessionId || !session.checkoutUrl) {
      throw new Error('Waffo Pancake 没有返回收银台');
    }
    await withTransaction(async (tx) => {
      await tx.query('UPDATE billing_orders SET session_id = $2 WHERE trade_no = $1', [
        tradeNo,
        session.sessionId,
      ]);
    });
    return { tradeNo, url: `${session.checkoutUrl}#token=${token.token}` };
  } catch (error) {
    await withTransaction(async (tx) => {
      await tx.query(`UPDATE billing_orders SET status = 'failed' WHERE trade_no = $1`, [tradeNo]);
    });
    throw error;
  }
}

/** A verified `order.completed` notification, as Pancake posts it. */
export interface PancakeEvent {
  eventType?: string;
  storeId?: string;
  mode?: string;
  data?: {
    orderId?: string;
    orderMerchantExternalId?: string | null;
    merchantProvidedBuyerIdentity?: string | null;
    currency?: string;
    paymentMethod?: string | null;
  };
}

/**
 * Settle one verified notification: paid → grant. Answers `'paid'` when the
 * order is (or became) paid, `'ignored'` for anything that is not ours, not a
 * completion, or inconsistent — the webhook answers 200 for ignored so
 * Pancake does not retry what will never match. A grant fault throws so the
 * webhook answers 500 and Pancake retries.
 */
export async function settlePancakeEvent(
  pool: ConnectableQueryable,
  event: PancakeEvent,
): Promise<'paid' | 'ignored'> {
  const config = pancakeConfig();
  const data = event.data ?? {};
  const tradeNo = data.orderMerchantExternalId ?? '';
  if (
    event.storeId !== config.storeId ||
    event.mode !== config.mode ||
    event.eventType !== 'order.completed' ||
    !tradeNo
  ) {
    return 'ignored';
  }
  const withTransaction = nodePostgresTransaction(pool as never);
  const order = await withTransaction(async (tx) => readOrder(tx, tradeNo));
  if (!order) return 'ignored';
  if (order.status === 'paid') return 'paid';
  if (
    order.status !== 'pending' ||
    data.merchantProvidedBuyerIdentity !== buyerIdentity(order.account_id) ||
    (data.currency ?? '').toUpperCase() !== CURRENCY
  ) {
    console.error(
      '[billing] 通知与订单对不上，需要人工核对',
      tradeNo,
      order.status,
      data.orderId,
      data.merchantProvidedBuyerIdentity,
      data.currency,
    );
    return 'ignored';
  }

  const idempotencyKey = `pancake:${tradeNo}`;
  await withTransaction(async (tx) => {
    // The guarded flip is the settlement lock: exactly one notification wins,
    // the rest answer settled without granting.
    const claimed = await tx.query<{ trade_no: string }>(
      `UPDATE billing_orders
          SET settle_status = 'settled'
        WHERE trade_no = $1
          AND settle_status = 'unsettled'
        RETURNING trade_no`,
      [tradeNo],
    );
    if (!claimed.rows[0]) return;
    // Idempotent by construction: a repeat of this trade no (settle_status was
    // somehow reset) answers the first grant.
    const store = new PgBillingStore(tx, { withTransaction: (body) => body(tx) });
    await store.grantCredits(order.account_id, {
      amount: order.credits,
      idempotencyKey,
      reference: `${order.kind} ${order.item} (${tradeNo})`,
    });
    if (order.kind === 'plan') {
      await grantPlanWindow(
        tx,
        order.account_id,
        order.item as PlanId,
        order.months,
        order.credited,
      );
    }
    await tx.query(
      `UPDATE billing_orders SET status = 'paid', paid_at = now() WHERE trade_no = $1`,
      [tradeNo],
    );
  });
  return 'paid';
}

async function readOrder(queryable: Queryable, tradeNo: string): Promise<OrderRow | null> {
  const result = await queryable.query<OrderRow>(
    `SELECT trade_no, account_id, kind, item, months, amount, credited, credits, currency,
            status, buyer_identity, settle_status
       FROM billing_orders
      WHERE trade_no = $1`,
    [tradeNo],
  );
  return result.rows[0] ?? null;
}

/**
 * Upsert the subscription window a paid plan produces (the proration math of
 * {@link planChange}, applied at settlement time with the checkout's
 * recorded deduction).
 */
async function grantPlanWindow(
  tx: Queryable,
  accountId: string,
  plan: PlanId,
  months: number,
  credited: number,
): Promise<void> {
  if (plan === 'free') return;
  const now = Date.now();
  const sub = await readSubscription(tx, accountId);
  const { cycle, startedAt, expiresAt } = planChange(sub, plan, months, now, credited);
  await tx.query(
    `INSERT INTO billing_subscriptions (account_id, plan, cycle, started_at, expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (account_id) DO UPDATE
        SET plan = $2, cycle = $3, started_at = $4, expires_at = $5, updated_at = now()`,
    [accountId, plan, cycle, new Date(startedAt), new Date(expiresAt)],
  );
}

/** The buyer polls this after returning from the checkout; settlement is not its job. */
export async function checkoutStatus(
  queryable: Queryable,
  accountId: string,
  tradeNo: string,
): Promise<{ status: string; kind: string; name: string } | null> {
  const order = await readOrder(queryable, tradeNo);
  if (!order || order.account_id !== accountId.toLowerCase()) return null;
  const name =
    order.kind === 'pack'
      ? (PACKS[order.item as keyof typeof PACKS]?.name ?? order.item)
      : (PLANS[order.item as PlanId]?.name ?? order.item);
  return { status: order.status, kind: order.kind, name };
}

/** The account's recent orders, newest first, for the billing page. */
export async function listOrders(
  queryable: Queryable,
  accountId: string,
  limit = 50,
): Promise<
  {
    tradeNo: string;
    kind: string;
    item: string;
    amount: number;
    status: string;
    createdAt: string;
  }[]
> {
  const result = await queryable.query<{
    trade_no: string;
    kind: string;
    item: string;
    amount: number;
    status: string;
    created_at: string | Date;
  }>(
    `SELECT trade_no, kind, item, amount, status, created_at
       FROM billing_orders
      WHERE account_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [accountId.toLowerCase(), Math.max(1, Math.min(limit, 200))],
  );
  return result.rows.map((row) => ({
    tradeNo: row.trade_no,
    kind: row.kind,
    item: row.item,
    amount: Number(row.amount),
    status: row.status,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}

/** Months a plan purchase covers, re-exported for callers outside this module. */
export { cycleMonths };

/** Shared persistence accessor for the billing routes (the app pool). */
export async function billingPersistence(): Promise<{
  pool: ConnectableQueryable;
  withTransaction: WithTransaction;
}> {
  const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return {
    pool: provider.pool as unknown as ConnectableQueryable,
    withTransaction: nodePostgresTransaction(provider.pool as never),
  };
}
