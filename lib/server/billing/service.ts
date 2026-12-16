/**
 * App-level fixed-credit billing for generation runs, over the
 * provider-neutral primitives of `@openmaic/storage/billing/pg` (wallet,
 * append-only ledger, idempotent reservations).
 *
 * The shape of the integration:
 *
 * - **One run, one reservation.** A start whose billing is enabled holds the
 *   run's fixed price (`generationBillingConfig`) from the owner's account
 *   inside the very transaction that creates the run
 *   (`createGenerationRun`'s `reserveCredits` seam), so a start that cannot
 *   be paid for creates no run at all. The reservation is recorded in
 *   `generation_run_credits` (migration 6 of the generation-runs store) with
 *   the account it was reserved against.
 * - **Reserve against the canonical account, settle against the recorded
 *   one.** The reserve goes to the run owner's canonical account (the end of
 *   its `owner_merges` chain — the wallet that holds the owner's credits
 *   now). The record keeps that account, and settlement always names the
 *   recorded one, so a claim that moves the owner afterwards can never
 *   re-point a running hold at another account's wallet.
 * - **Settlement is fenced, never an after-the-fire notification.** Credits
 *   settle inside the store's own fenced terminal transitions — a lease-held
 *   commit into `completed` captures the hold (the course was delivered), a
 *   transition into `ended` (an explicit discard, or the course's deletion)
 *   releases what is still held, and a run whose hold was already captured
 *   keeps its charge. `onRunEvent` is deliberately not used: the hooks
 *   runtime does not promise those calls, and billing must not rely on them.
 * - **Disabled billing preserves today's behavior.** With
 *   `OPENMAIC_BILLING_CREDITS_PER_RUN` unset, no reservation is made, no
 *   start is refused, and settlement finds no record and does nothing.
 *   Settlement is deliberately not gated: a hold made while billing was
 *   enabled still settles after the feature is turned off.
 *
 * Only storage-level faults (`BillingError` that is not an insufficient
 * balance) surface as faults; a start refused for billing is an answer the
 * caller sees (`GenerationBillingRefusedError`, mapped by `startRefusal`).
 */
import { randomUUID } from 'node:crypto';

import { BillingError, isBillingAccountId } from '@openmaic/storage';
import { PgBillingStore, ensureBillingSchema } from '@openmaic/storage/billing/pg';
import type { Queryable } from '@openmaic/storage/document/pg';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';

import { generationBillingConfig } from './config';
import { GenerationBillingRefusedError } from './errors';

/** The billing schema, provisioned like the run store's own: lazily, under the bootstrap lock. */
const SCHEMA_STATE_KEY = Symbol.for('openmaic.generation-billing.schema');
const schemaState = globalThis as typeof globalThis & {
  [SCHEMA_STATE_KEY]?: { connectionString: string; ready: Promise<void> };
};

/**
 * Create or migrate the billing tables (`billing_wallets`, the ledger, the
 * reservations) for the process's database, once per connection string; a
 * no-op afterwards. Called before a start reserves, so the reserve never runs
 * against missing tables.
 */
export async function ensureGenerationBillingSchema(): Promise<void> {
  const connectionString = process.env.DATABASE_URL ?? '';
  const persistence = await getServerPersistenceProvider(connectionString);
  const cached = schemaState[SCHEMA_STATE_KEY];
  if (!cached || cached.connectionString !== connectionString) {
    const ready = withSchemaBootstrapLock(
      persistence.pool as unknown as ConnectableQueryable,
      ensureBillingSchema,
    );
    schemaState[SCHEMA_STATE_KEY] = { connectionString, ready };
    ready.catch(() => {
      if (schemaState[SCHEMA_STATE_KEY]?.ready === ready) delete schemaState[SCHEMA_STATE_KEY];
    });
  }
  await schemaState[SCHEMA_STATE_KEY]!.ready;
}

/** Forget the provisioned schema (tests that drop it). */
export function resetGenerationBillingSchemaForTests(): void {
  delete schemaState[SCHEMA_STATE_KEY];
}

/**
 * The billing account a canonical owner id stands for: the `acct:<uuid>` ids
 * the account auth mints, lower-cased so one account is one wallet whatever
 * case its id was minted with. Any other owner — an anonymous one, or a
 * deployment whose accounts do not mint billing ids — is refused.
 */
export function billingAccountOfOwner(canonicalOwnerId: string): string {
  if (!isBillingAccountId(canonicalOwnerId)) {
    throw new GenerationBillingRefusedError(
      'account-required',
      'Generation on this deployment costs credits, which only account owners have. ' +
        'Sign in with an account to start a course.',
    );
  }
  return canonicalOwnerId.toLowerCase();
}

/** The billing store pinned to `tx`: every statement lands on the caller's transaction. */
function billingStoreOn(tx: Queryable): PgBillingStore {
  return new PgBillingStore(tx, { withTransaction: (body) => body(tx) });
}

/**
 * Reserve the run's fixed credits on `tx`, the transaction that creates the
 * run, and record them in `generation_run_credits` for settlement. A no-op
 * while billing is disabled. Throws {@link GenerationBillingRefusedError} for
 * an owner with no billing account or an insufficient balance — the create
 * transaction rolls back, so no run is left behind — and any storage fault.
 * The billing tables must exist (see {@link reserveGenerationRunStartCredits}).
 */
export async function reserveGenerationRunCredits(
  tx: Queryable,
  runId: string,
  canonicalOwnerId: string,
): Promise<void> {
  const config = generationBillingConfig();
  if (!config.enabled) return;
  const accountId = billingAccountOfOwner(canonicalOwnerId);
  const reservationId = `res:${randomUUID()}`;
  try {
    await billingStoreOn(tx).reserveCredits(accountId, {
      id: reservationId,
      amount: config.creditsPerRun,
      reference: `generation run ${runId}`,
      expiresAt: new Date(Date.now() + config.reservationTtlMs),
    });
  } catch (error) {
    if (error instanceof BillingError && error.code === 'insufficient_credits') {
      throw new GenerationBillingRefusedError(
        'insufficient-credits',
        `This account does not have the ${config.creditsPerRun} credits a course generation ` +
          'costs. Ask the account owner for credits and try again.',
      );
    }
    throw error;
  }
  await tx.query(
    `INSERT INTO generation_run_credits (run_id, account_id, reservation_id, amount)
     VALUES ($1, $2, $3, $4)`,
    [runId, accountId, reservationId, config.creditsPerRun],
  );
}

/**
 * The start's seam: provision the billing schema (once per process), then
 * reserve. This is what `startGenerationRun` wires into
 * `createGenerationRun`'s `reserveCredits`, so a deployment's first billed
 * start brings the tables up rather than every boot.
 */
export async function reserveGenerationRunStartCredits(
  tx: Queryable,
  runId: string,
  canonicalOwnerId: string,
): Promise<void> {
  if (!generationBillingConfig().enabled) return;
  await ensureGenerationBillingSchema();
  await reserveGenerationRunCredits(tx, runId, canonicalOwnerId);
}

/** How a run reached its terminal state; decides capture against release. */
export type GenerationRunCreditOutcome = 'completed' | 'ended';

interface RunCreditRecord extends Record<string, unknown> {
  account_id: string;
  reservation_id: string;
}

/**
 * Settle the credits a run's start reserved, on `tx`, the transaction of the
 * fenced terminal transition itself: a run that completed captures its hold
 * (the one spend of the reservation), a run that ended — an explicit discard,
 * or its course's deletion — releases what is still held, and a hold that was
 * already captured keeps its charge. A run without a record (billing was off,
 * or disabled since before the run started) is a no-op.
 *
 * Not gated on the current configuration on purpose: a hold made while
 * billing was enabled must settle even after the feature is turned off.
 * Settlement failures fail the transition (and are retried with it) rather
 * than silently giving the course away.
 */
export async function settleGenerationRunCredits(
  tx: Queryable,
  runId: string,
  outcome: GenerationRunCreditOutcome,
): Promise<void> {
  const recorded = await tx.query<RunCreditRecord>(
    'SELECT account_id, reservation_id FROM generation_run_credits WHERE run_id = $1',
    [runId],
  );
  const record = recorded.rows[0];
  if (!record) return;
  const store = billingStoreOn(tx);
  if (outcome === 'completed') {
    await store.captureReservation(record.account_id, record.reservation_id);
    return;
  }
  // The run ended without completing: return what is still held. A hold this
  // run already spent (it completed first and was ended later, with its
  // course) stays spent.
  const reservation = await store.getReservation(record.account_id, record.reservation_id);
  if (reservation?.status === 'held') {
    await store.releaseReservation(record.account_id, record.reservation_id);
  }
}
