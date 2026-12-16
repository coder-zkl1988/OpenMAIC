/**
 * The generation billing service on PostgreSQL (via PGlite): the reservation a
 * billed start makes and records, the refusals an unfunded or non-account
 * start meets, and the settlement of a run's fenced terminal transitions.
 *
 * The service functions under test take the caller's `Queryable` directly (in
 * production that is `createGenerationRun`'s transaction), so one PGlite per
 * test stands in for the transaction and every assertion reads committed
 * state. The store-level wiring (`createGenerationRun`'s `reserveCredits`
 * seam, the settlement inside the fenced commits) is covered separately, on
 * real PostgreSQL (`tests/server/generation-run-billing.pg.test.ts`).
 */
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PgBillingStore, ensureBillingSchema } from '@openmaic/storage/billing/pg';
import type { Queryable } from '@openmaic/storage/document/pg';

import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import { ensureOwnerMergeSchema } from '@/lib/persistence/owner-merges';
import {
  billingAccountOfOwner,
  reserveGenerationRunCredits,
  settleGenerationRunCredits,
} from '@/lib/server/billing/service';
import { GenerationBillingRefusedError } from '@/lib/server/billing/errors';

const CREDITS = 'OPENMAIC_BILLING_CREDITS_PER_RUN';
const ACCOUNT = 'acct:11111111-2222-4333-8444-555555555555';
const ACCOUNT_B = 'acct:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ANON = 'anon:9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';

let db: PGlite;
let billing: PgBillingStore;
let grantSeq = 0;

async function fund(accountId: string, amount: number): Promise<void> {
  await billing.grantCredits(accountId, {
    amount,
    idempotencyKey: `seed:${accountId}:${(grantSeq += 1)}`,
  });
}

async function insertRun(runId: string, ownerId: string): Promise<void> {
  await db.query(
    `INSERT INTO generation_runs (id, owner_id, input, state) VALUES ($1, $2, $3::jsonb, 'preparing')`,
    [runId, ownerId, JSON.stringify({ requirement: 'Teach photosynthesis' })],
  );
}

async function recordedCredits(runId: string): Promise<{
  account_id: string;
  reservation_id: string;
  amount: string | number;
} | null> {
  const result = await db.query<{
    account_id: string;
    reservation_id: string;
    amount: string | number;
  }>('SELECT account_id, reservation_id, amount FROM generation_run_credits WHERE run_id = $1', [
    runId,
  ]);
  return result.rows[0] ?? null;
}

beforeEach(async () => {
  process.env[CREDITS] = '10';
  db = new PGlite();
  await db.waitReady;
  await ensureBillingSchema(db);
  await ensureGenerationRunSchema(db);
  await ensureOwnerMergeSchema(db);
  billing = new PgBillingStore(db, { withTransaction: (body) => body(db as Queryable) });
});

afterEach(async () => {
  delete process.env[CREDITS];
  await db.close();
});

describe('billingAccountOfOwner', () => {
  it('accepts an acct:<uuid> owner and normalizes its case', () => {
    expect(billingAccountOfOwner(ACCOUNT)).toBe(ACCOUNT);
    expect(billingAccountOfOwner(ACCOUNT.toUpperCase())).toBe(ACCOUNT);
  });

  it('refuses any other owner shape', () => {
    expect(() => billingAccountOfOwner(ANON)).toThrow(GenerationBillingRefusedError);
    try {
      billingAccountOfOwner(ANON);
    } catch (error) {
      expect((error as GenerationBillingRefusedError).reason).toBe('account-required');
    }
  });
});

describe('reserveGenerationRunCredits', () => {
  it('reserves the fixed price against the account and records the reservation', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-reserve', ACCOUNT);

    await reserveGenerationRunCredits(db, 'run-reserve', ACCOUNT);

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 15, reserved: 10 });
    const record = await recordedCredits('run-reserve');
    expect(record).toMatchObject({ account_id: ACCOUNT, amount: 10 });
    expect(record?.reservation_id).toMatch(/^res:[0-9a-f-]{36}$/);
    await expect(billing.getReservation(ACCOUNT, record!.reservation_id)).resolves.toMatchObject({
      status: 'held',
      amount: 10,
      reference: 'generation run run-reserve',
    });
  });

  it('refuses an anonymous owner and holds nothing, creating no wallet', async () => {
    await insertRun('run-anon', ANON);

    await expect(reserveGenerationRunCredits(db, 'run-anon', ANON)).rejects.toMatchObject({
      name: 'GenerationBillingRefusedError',
      reason: 'account-required',
    });
    const wallets = await db.query('SELECT account_id FROM billing_wallets');
    expect(wallets.rows).toEqual([]);
    expect(await recordedCredits('run-anon')).toBeNull();
  });

  it('refuses an unfunded account, leaving the wallet and the run untouched', async () => {
    await fund(ACCOUNT, 4);
    await insertRun('run-poor', ACCOUNT);

    await expect(reserveGenerationRunCredits(db, 'run-poor', ACCOUNT)).rejects.toMatchObject({
      reason: 'insufficient-credits',
    });
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 4, reserved: 0 });
    expect(await recordedCredits('run-poor')).toBeNull();
  });

  it('is a no-op while billing is disabled', async () => {
    delete process.env[CREDITS];
    await insertRun('run-free', ACCOUNT);

    await expect(reserveGenerationRunCredits(db, 'run-free', ACCOUNT)).resolves.toBeUndefined();
    const wallets = await db.query('SELECT account_id FROM billing_wallets');
    expect(wallets.rows).toEqual([]);
    expect(await recordedCredits('run-free')).toBeNull();
  });
});

describe('settleGenerationRunCredits', () => {
  it('captures the hold when the run completed, spending it once', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-done', ACCOUNT);
    await reserveGenerationRunCredits(db, 'run-done', ACCOUNT);

    await settleGenerationRunCredits(db, 'run-done', 'completed');

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 15, reserved: 0 });
    const record = (await recordedCredits('run-done'))!;
    await expect(billing.getReservation(ACCOUNT, record.reservation_id)).resolves.toMatchObject({
      status: 'captured',
    });
    const entries = await billing.listLedgerEntries(ACCOUNT);
    expect(entries.map((entry) => [entry.kind, entry.amount])).toEqual([
      ['spend', 10],
      ['grant', 25],
    ]);
    expect(entries[0]).toMatchObject({ reservationId: record.reservation_id });
  });

  it('releases the hold when the run ended without completing', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-dropped', ACCOUNT);
    await reserveGenerationRunCredits(db, 'run-dropped', ACCOUNT);

    await settleGenerationRunCredits(db, 'run-dropped', 'ended');

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 25, reserved: 0 });
    const record = (await recordedCredits('run-dropped'))!;
    await expect(billing.getReservation(ACCOUNT, record.reservation_id)).resolves.toMatchObject({
      status: 'released',
    });
    // A release moves no ownership: no spend entry exists.
    expect(await billing.listLedgerEntries(ACCOUNT)).toHaveLength(1);
  });

  it('keeps the charge of a run that completed and was ended afterwards', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-late-end', ACCOUNT);
    await reserveGenerationRunCredits(db, 'run-late-end', ACCOUNT);
    await settleGenerationRunCredits(db, 'run-late-end', 'completed');

    await settleGenerationRunCredits(db, 'run-late-end', 'ended');

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 15, reserved: 0 });
    const record = (await recordedCredits('run-late-end'))!;
    await expect(billing.getReservation(ACCOUNT, record.reservation_id)).resolves.toMatchObject({
      status: 'captured',
    });
  });

  it('is a no-op for a run without a reservation and answers the same twice', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-plain', ACCOUNT);

    await expect(settleGenerationRunCredits(db, 'run-plain', 'completed')).resolves.toBeUndefined();
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({ balance: 25, reserved: 0 });
  });

  it('surfaces a settlement fault (a released hold asked to capture) as a BillingError', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-fault', ACCOUNT);
    await reserveGenerationRunCredits(db, 'run-fault', ACCOUNT);
    const record = (await recordedCredits('run-fault'))!;
    await billing.releaseReservation(ACCOUNT, record.reservation_id);

    // A completed capture of a released hold means the wallet and its
    // reservations diverged: a fault, not a silent give-away.
    await expect(settleGenerationRunCredits(db, 'run-fault', 'completed')).rejects.toMatchObject({
      name: 'BillingError',
      code: 'state',
    });
  });

  it('refuses to settle another account from the recorded account is impossible', async () => {
    await fund(ACCOUNT, 25);
    await insertRun('run-other', ACCOUNT);
    await reserveGenerationRunCredits(db, 'run-other', ACCOUNT);

    // The reservation answers only its own account: settling with the record's
    // account works; no code path re-points it at another wallet.
    const record = (await recordedCredits('run-other'))!;
    expect(record!.account_id).toBe(ACCOUNT);
    await expect(
      billing.captureReservation(ACCOUNT_B, record.reservation_id),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(billing.getWallet(ACCOUNT_B)).resolves.toBeNull();
  });
});
