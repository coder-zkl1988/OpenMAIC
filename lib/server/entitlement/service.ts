/**
 * The account entitlement read: one authenticated account's public
 * entitlement document (`app/api/account/entitlement/route.ts`).
 *
 * Provider-neutral: it reads the account's wallet through the billing
 * primitives of the storage package (`@openmaic/storage/billing/pg` — wallet,
 * ledger and reservations, all in integer credit units, no payment vendor)
 * and attaches the public catalog (`./public-catalog`). It never resolves a
 * model, consults provider configuration or touches a credential.
 *
 * The account id always arrives from the caller's authenticated principal —
 * the `acct:<uuid>` id the account auth mints (`lib/server/account-auth`).
 * The service accepts nothing else, so a client cannot read an account it is
 * not: a principal that names no account is refused at the route, and a
 * caller that bypasses the route is refused here.
 */
import { isBillingAccountId } from '@openmaic/storage';
import {
  ensureBillingSchema,
  PgBillingStore,
  type Queryable,
  type WithTransaction,
} from '@openmaic/storage/billing/pg';

import { readSubscription } from '@/lib/server/billing/orders';
import { publicModelCatalog } from './public-catalog';
import { ENTITLEMENT_REVISION, ENTITLEMENT_SCHEMA, type AccountEntitlement } from './types';

const ensuredSchemas = new WeakMap<Queryable, Promise<void>>();

/**
 * The billing tables are provisioned lazily, like every store the persistence
 * provider's bootstrap does not create: the first entitlement read applies
 * the billing migrations, later reads share the memoized run, and a failed
 * run is dropped from the memo so a later request retries it.
 */
async function ensuredBillingSchema(queryable: Queryable): Promise<void> {
  const existing = ensuredSchemas.get(queryable);
  if (existing) return existing;
  const run = ensureBillingSchema(queryable).then(
    () => undefined,
    (error: unknown) => {
      ensuredSchemas.delete(queryable);
      throw error;
    },
  );
  ensuredSchemas.set(queryable, run);
  return run;
}

export async function readAccountEntitlement(
  queryable: Queryable,
  withTransaction: WithTransaction,
  accountId: string,
): Promise<AccountEntitlement> {
  if (!isBillingAccountId(accountId)) {
    throw new Error(
      `the entitlement read needs an acct:<uuid> account id, got ${JSON.stringify(accountId)}`,
    );
  }
  accountId = accountId.toLowerCase();
  await ensuredBillingSchema(queryable);
  const wallet = await new PgBillingStore(queryable, { withTransaction }).getWallet(accountId);
  const subscription = await readSubscription(queryable, accountId);
  return {
    schema: ENTITLEMENT_SCHEMA,
    revision: ENTITLEMENT_REVISION,
    // The account-auth gate is the status source: the principal got here
    // through `accountSessionAuthMethod`, which refuses a disabled account's
    // session (`disabled_at`), so the read only ever answers an active
    // account. See `AccountStatus` for why the field stays in the contract.
    account: { status: 'active' },
    credits: {
      available: wallet?.balance ?? 0,
      reserved: wallet?.reserved ?? 0,
    },
    models: publicModelCatalog(subscription.plan),
  };
}
