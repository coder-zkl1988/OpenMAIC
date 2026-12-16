/**
 * Billing wired into the run store on PostgreSQL: the reservation inside the
 * `createGenerationRun` transaction, its refusal of an unfunded or
 * non-account start without leaving a run behind, and the settlement of the
 * fenced terminal transitions — a completion commit captures, an explicit
 * discard releases, an end after a completion keeps the charge.
 *
 * Drives the same wiring `startGenerationRun` installs
 * (`reserveGenerationRunStartCredits`) against the real store functions, with
 * no run engine: the steps are not involved in billing.
 */
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PgBillingStore, ensureBillingSchema } from '@openmaic/storage/billing/pg';
import type { Queryable, WithTransaction } from '@openmaic/storage/document/pg';
import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';

import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import { ensureOwnerMergeSchema } from '@/lib/persistence/owner-merges';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { stopAgentEventNotifyBus } from '@/lib/server/agent-runtime/event-notify-bus';
import {
  reserveGenerationRunStartCredits,
  resetGenerationBillingSchemaForTests,
  settleGenerationRunCredits,
} from '@/lib/server/billing/service';
import {
  claimNextGenerationRun,
  commitGenerationRun,
  createGenerationRun,
  discardGenerationRun,
  endGenerationRunsOfDeletedCourseIn,
  readGenerationRun,
  reapExpiredGenerationRunReservations,
  resetGenerationRunSchemaForTests,
} from '@/lib/server/generation/run/store';
import type { GenerationRunInput } from '@/lib/server/generation/run/types';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_generation_billing_test';
const CREDITS = 'OPENMAIC_BILLING_CREDITS_PER_RUN';
const ACCOUNT = 'acct:11111111-2222-4333-8444-555555555555';
const ACCOUNT_UPPER = ACCOUNT.toUpperCase();
const ANON = 'anon:9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const PRICE = 10;

function runInput(): GenerationRunInput {
  return {
    requirement: 'Teach photosynthesis',
    materialIds: [],
    interactive: false,
    taskEngine: false,
    agents: { mode: 'auto' },
    learnerProfile: { nickname: 'Sam', bio: 'Grade 8' },
    outlineReview: 'wait',
  };
}

describe.skipIf(!contractUrl)('generation run billing on PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let withTransaction: WithTransaction;
  let billing: PgBillingStore;
  const previousEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    [CREDITS]: process.env[CREDITS],
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${TEST_SCHEMA}` });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=generation-billing`;
    process.env.DATABASE_URL = databaseUrl;
    resetGenerationRunSchemaForTests();
    resetGenerationBillingSchemaForTests();
    await getServerPersistenceProvider(databaseUrl, () => pool);
    // The run store provisions its schema lazily (its first create does it);
    // this suite reads the tables before that, so provision them here, the
    // same way.
    await withSchemaBootstrapLock(pool as unknown as ConnectableQueryable, async (locked) => {
      await ensureGenerationRunSchema(locked);
      await ensureOwnerMergeSchema(locked);
    });
    await ensureBillingSchema(pool as unknown as Queryable);
    withTransaction = nodePostgresTransaction(pool as unknown as ConnectableQueryable);
    billing = new PgBillingStore(pool as unknown as Queryable, { withTransaction });
  });

  beforeEach(async () => {
    process.env[CREDITS] = String(PRICE);
    await pool.query(
      `TRUNCATE generation_run_credits, generation_run_commands, generation_run_events,
              generation_run_steps, generation_runs, owner_merges CASCADE`,
    );
    await pool.query('DELETE FROM billing_reservations');
    await pool.query('DELETE FROM billing_ledger_entries');
    await pool.query('DELETE FROM billing_wallets');
  });

  afterAll(async () => {
    await stopAgentEventNotifyBus();
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetGenerationRunSchemaForTests();
    resetGenerationBillingSchemaForTests();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  /** The same wiring `startGenerationRun` installs (a no-op while billing is off). */
  function create(ownerId: string) {
    return createGenerationRun(ownerId, runInput(), {
      maxActiveRunsPerOwner: 50,
      maxWaitingRunsPerOwner: 50,
      reserveCredits: reserveGenerationRunStartCredits,
    });
  }

  let grantSeq = 0;

  async function fund(amount: number): Promise<void> {
    await billing.grantCredits(ACCOUNT, {
      amount,
      idempotencyKey: `seed:${(grantSeq += 1)}`,
    });
  }

  async function recordedCredits(runId: string) {
    const result = await pool.query<{
      account_id: string;
      reservation_id: string;
      amount: string;
    }>('SELECT account_id, reservation_id, amount FROM generation_run_credits WHERE run_id = $1', [
      runId,
    ]);
    const row = result.rows[0];
    // BIGINT answers as text; the held amount is small and exact.
    return row ? { ...row, amount: Number(row.amount) } : null;
  }

  async function spendCount(): Promise<number> {
    const entries = await billing.listLedgerEntries(ACCOUNT);
    return entries.filter((entry) => entry.kind === 'spend').length;
  }

  async function claim(runId: string) {
    const claimed = await claimNextGenerationRun('worker-billing', {
      leaseTtlMs: 60_000,
      maxTakeovers: 3,
      runId,
    });
    expect(claimed).not.toBeNull();
    return claimed!;
  }

  it('reserves the fixed price with the run, against the canonical account', async () => {
    await fund(3 * PRICE);

    const run = await create(ACCOUNT);

    expect(run.state).toBe('preparing');
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 2 * PRICE,
      reserved: PRICE,
    });
    const record = await recordedCredits(run.id);
    expect(record).toMatchObject({ account_id: ACCOUNT, amount: PRICE });
    await expect(billing.getReservation(ACCOUNT, record!.reservation_id)).resolves.toMatchObject({
      status: 'held',
      reference: `generation run ${run.id}`,
    });
  });

  it('normalizes the account id, so one account is one wallet', async () => {
    await fund(3 * PRICE);

    const run = await create(ACCOUNT_UPPER);

    const record = await recordedCredits(run.id);
    expect(record).toMatchObject({ account_id: ACCOUNT, amount: PRICE });
    // The hold landed on the lower-cased account: one account, one wallet,
    // whatever case the owner id was minted with.
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 2 * PRICE,
      reserved: PRICE,
    });
    const wallets = await pool.query<{ n: string }>('SELECT count(*) AS n FROM billing_wallets');
    expect(Number(wallets.rows[0]!.n)).toBe(1);
  });

  it('refuses an unfunded start and leaves no run, hold or record', async () => {
    await fund(Math.floor(PRICE / 2));

    await expect(create(ACCOUNT)).rejects.toMatchObject({
      name: 'GenerationBillingRefusedError',
      reason: 'insufficient-credits',
    });

    const runs = await pool.query<{ n: string }>('SELECT count(*) AS n FROM generation_runs');
    expect(Number(runs.rows[0]!.n)).toBe(0);
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: Math.floor(PRICE / 2),
      reserved: 0,
    });
    const credits = await pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM generation_run_credits',
    );
    expect(Number(credits.rows[0]!.n)).toBe(0);
  });

  it('refuses an anonymous owner while billing is on, creating no wallet', async () => {
    await expect(create(ANON)).rejects.toMatchObject({
      name: 'GenerationBillingRefusedError',
      reason: 'account-required',
    });
    const wallets = await pool.query<{ n: string }>('SELECT count(*) AS n FROM billing_wallets');
    expect(Number(wallets.rows[0]!.n)).toBe(0);
    const runs = await pool.query<{ n: string }>('SELECT count(*) AS n FROM generation_runs');
    expect(Number(runs.rows[0]!.n)).toBe(0);
  });

  it('reserves against the canonical account when the start owner was claimed into it', async () => {
    await fund(3 * PRICE);
    await pool.query('INSERT INTO owner_merges (from_owner_id, to_owner_id) VALUES ($1, $2)', [
      ANON,
      ACCOUNT,
    ]);

    const run = await create(ANON);

    const record = await recordedCredits(run.id);
    expect(record).toMatchObject({ account_id: ACCOUNT, amount: PRICE });
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 2 * PRICE,
      reserved: PRICE,
    });
  });

  it('captures the hold on the fenced completion commit', async () => {
    await fund(3 * PRICE);
    const run = await create(ACCOUNT);

    await commitGenerationRun((await claim(run.id)).lease, {
      patch: { state: 'completed', step: null, releaseLease: true },
      events: [{ type: 'completed', data: { stageId: 'stage-billing' } }],
    });

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 2 * PRICE,
      reserved: 0,
    });
    const record = await recordedCredits(run.id);
    await expect(billing.getReservation(ACCOUNT, record!.reservation_id)).resolves.toMatchObject({
      status: 'captured',
    });
    expect(await spendCount()).toBe(1);
    // Idempotent: settling the same terminal commit again answers the original.
    await settleGenerationRunCredits(pool as unknown as Queryable, run.id, 'completed');
    expect(await spendCount()).toBe(1);
  });

  it('releases the hold on an explicit discard', async () => {
    await fund(3 * PRICE);
    const run = await create(ACCOUNT);

    await expect(discardGenerationRun(run.id, ACCOUNT)).resolves.toMatchObject({ state: 'ended' });

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 3 * PRICE,
      reserved: 0,
    });
    const record = await recordedCredits(run.id);
    await expect(billing.getReservation(ACCOUNT, record!.reservation_id)).resolves.toMatchObject({
      status: 'released',
    });
    expect(await spendCount()).toBe(0);
  });

  it('keeps the charge when a completed run with unplaced media is ended', async () => {
    await fund(3 * PRICE);
    const run = await create(ACCOUNT);
    await commitGenerationRun((await claim(run.id)).lease, {
      patch: { state: 'completed', step: null, releaseLease: true },
    });
    // A completed run that still has media to generate ends with its course.
    await pool.query(
      'UPDATE generation_runs SET stage_id = $2, media_pending = true WHERE id = $1',
      [run.id, 'stage-billing'],
    );
    const ended = (await withTransaction((tx) =>
      endGenerationRunsOfDeletedCourseIn(tx, 'stage-billing'),
    )) as Awaited<ReturnType<typeof endGenerationRunsOfDeletedCourseIn>>;
    expect(ended.map(({ run: endedRun }) => endedRun.state)).toEqual(['ended']);

    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 2 * PRICE,
      reserved: 0,
    });
    expect(await spendCount()).toBe(1);
  });

  it('ends an expired unfinished run and releases its hold', async () => {
    await fund(3 * PRICE);
    const run = await create(ACCOUNT);
    await pool.query(
      `UPDATE billing_reservations b
          SET expires_at = now() - interval '1 minute'
         FROM generation_run_credits c
        WHERE c.run_id = $1 AND c.reservation_id = b.id`,
      [run.id],
    );

    await expect(reapExpiredGenerationRunReservations()).resolves.toBe(1);
    await expect(readGenerationRun(run.id, ACCOUNT)).resolves.toMatchObject({
      state: 'ended',
      leaseWorkerId: null,
    });
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 3 * PRICE,
      reserved: 0,
    });
    const record = await recordedCredits(run.id);
    await expect(billing.getReservation(ACCOUNT, record!.reservation_id)).resolves.toMatchObject({
      status: 'released',
    });
  });

  it('does not let a released expired hold block a completed run', async () => {
    await fund(3 * PRICE);
    const run = await create(ACCOUNT);
    const record = await recordedCredits(run.id);
    await billing.releaseReservation(ACCOUNT, record!.reservation_id);
    await pool.query(
      `UPDATE billing_reservations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [record!.reservation_id],
    );

    await expect(reapExpiredGenerationRunReservations()).resolves.toBe(0);
    await expect(readGenerationRun(run.id, ACCOUNT)).resolves.toMatchObject({ state: 'preparing' });
  });

  it('changes nothing for a start while billing is disabled', async () => {
    delete process.env[CREDITS];

    const run = await create(ACCOUNT);

    expect(run.state).toBe('preparing');
    const wallets = await pool.query<{ n: string }>('SELECT count(*) AS n FROM billing_wallets');
    expect(Number(wallets.rows[0]!.n)).toBe(0);
    expect(await recordedCredits(run.id)).toBeNull();
    expect(await readGenerationRun(run.id, ACCOUNT)).toMatchObject({ state: 'preparing' });
  });

  it('rolls the hold back with the run when the create transaction faults', async () => {
    await fund(3 * PRICE);
    const faulting = createGenerationRun(ACCOUNT, runInput(), {
      maxActiveRunsPerOwner: 50,
      maxWaitingRunsPerOwner: 50,
      reserveCredits: async (tx, runId, canonicalOwnerId) => {
        await reserveGenerationRunStartCredits(tx, runId, canonicalOwnerId);
        throw new Error('a fault after the hold');
      },
    });
    await expect(faulting).rejects.toThrow('a fault after the hold');

    const runs = await pool.query<{ n: string }>('SELECT count(*) AS n FROM generation_runs');
    expect(Number(runs.rows[0]!.n)).toBe(0);
    // The hold rolled back with the run.
    await expect(billing.getWallet(ACCOUNT)).resolves.toMatchObject({
      balance: 3 * PRICE,
      reserved: 0,
    });
  });
});
