import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  BILLING_PG_MIGRATIONS,
  PgBillingStore,
  ensureBillingSchema,
  type PgBillingStoreOptions,
  type Queryable,
} from '../src/billing/pg.js';
import {
  BillingError,
  isBillingAccountId,
  isBillingAmount,
  isBillingIdempotencyKey,
  isBillingReservationId,
} from '../src/billing/types.js';

const ACCOUNT_A = 'acct:11111111-2222-4333-8444-555555555555';
const ACCOUNT_B = 'acct:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeStore(db: PGlite, now?: () => Date): PgBillingStore {
  return new PgBillingStore(db, {
    withTransaction: (body) => db.transaction((tx: Queryable) => body(tx)),
    ...(now ? { now } : {}),
  });
}

/** A grant of `n` units with a unique idempotency key per call. */
let grantSeq = 0;

async function fund(db: PGlite, accountId: string, amount: number): Promise<void> {
  const store = makeStore(db);
  await store.grantCredits(accountId, {
    amount,
    idempotencyKey: `seed:${accountId}:${(grantSeq += 1)}`,
  });
}

describe('billing validators', () => {
  test('accept exactly the id shapes the account auth and callers mint', () => {
    expect(isBillingAccountId(ACCOUNT_A)).toBe(true);
    expect(isBillingAccountId('acct:11111111-2222-2333-8444-555555555555')).toBe(false);
    expect(isBillingAccountId('user-1')).toBe(false);
    expect(isBillingAccountId('')).toBe(false);
    expect(isBillingReservationId('res:11111111-2222-4333-8444-555555555555')).toBe(true);
    expect(isBillingReservationId('run_123')).toBe(false);
    expect(isBillingIdempotencyKey('order_1')).toBe(true);
    expect(isBillingIdempotencyKey('-leading-sign')).toBe(false);
  });

  test('amounts are positive safe integers only', () => {
    expect(isBillingAmount(1)).toBe(true);
    expect(isBillingAmount(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isBillingAmount(0)).toBe(false);
    expect(isBillingAmount(-5)).toBe(false);
    expect(isBillingAmount(1.5)).toBe(false);
    expect(isBillingAmount(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isBillingAmount('10')).toBe(false);
  });
});

describe('PgBillingStore with PGlite', () => {
  let db: PGlite;
  let store: PgBillingStore;
  let clock: number;

  beforeEach(async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureBillingSchema(db);
    clock = 1_700_000_000_000;
    store = makeStore(db, () => new Date((clock += 1_000)));
  });

  afterEach(async () => {
    await db.close();
  });

  describe('schema', () => {
    test('is idempotent and recorded under the billing store', async () => {
      await ensureBillingSchema(db);
      const recorded = await db.query<{ version: number; name: string }>(
        `SELECT version, name FROM openmaic_schema_migrations WHERE store = 'billing'
          ORDER BY version`,
      );
      expect(recorded.rows).toEqual([
        { version: 1, name: BILLING_PG_MIGRATIONS.migrations[0]!.name },
      ]);
    });
  });

  describe('wallets and grants', () => {
    test('a fresh account has no wallet until the first grant', async () => {
      await expect(store.getWallet(ACCOUNT_A)).resolves.toBeNull();
      const { wallet } = await store.grantCredits(ACCOUNT_A, { amount: 100 });
      expect(wallet).toMatchObject({ accountId: ACCOUNT_A, balance: 100, reserved: 0 });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 100,
        reserved: 0,
      });
    });

    test('canonicalizes case-insensitive account ids to one wallet key', async () => {
      await fund(db, ACCOUNT_A, 100);
      await expect(store.getWallet(ACCOUNT_A.toUpperCase())).resolves.toMatchObject({
        accountId: ACCOUNT_A,
        balance: 100,
      });
      await expect(
        store.grantCredits(ACCOUNT_A.toUpperCase(), { amount: 25, idempotencyKey: 'upper_1' }),
      ).resolves.toMatchObject({ wallet: { accountId: ACCOUNT_A, balance: 125 } });
      const wallets = await db.query<{ n: string }>('SELECT count(*) AS n FROM billing_wallets');
      expect(Number(wallets.rows[0]!.n)).toBe(1);
    });

    test('rejects database-invalid reference strings before opening a transaction', async () => {
      await expect(
        store.grantCredits(ACCOUNT_A, { amount: 1, reference: 'bad\u0000reference' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toBeNull();
    });

    test('a grant appends exactly one ledger entry carrying the projection it left', async () => {
      const { entry } = await store.grantCredits(ACCOUNT_A, {
        amount: 40,
        reference: 'top-up',
      });
      expect(entry).toMatchObject({
        accountId: ACCOUNT_A,
        kind: 'grant',
        amount: 40,
        balanceAfter: 40,
        reservedAfter: 0,
        idempotencyKey: null,
        reference: 'top-up',
        reservationId: null,
      });

      await fund(db, ACCOUNT_A, 60);
      const entries = await store.listLedgerEntries(ACCOUNT_A);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ amount: 60, balanceAfter: 100 });
      expect(entries[1]).toMatchObject({ amount: 40, balanceAfter: 40 });
    });

    test('a grant is idempotent under its key and credits nothing on a repeat', async () => {
      const first = await store.grantCredits(ACCOUNT_A, {
        amount: 25,
        idempotencyKey: 'order_1',
      });
      const repeat = await store.grantCredits(ACCOUNT_A, {
        amount: 25,
        idempotencyKey: 'order_1',
      });

      expect(repeat.repeated).toBe(true);
      expect(repeat.entry.id).toBe(first.entry.id);
      expect(repeat.wallet).toMatchObject({ balance: 25 });

      const entries = await store.listLedgerEntries(ACCOUNT_A);
      expect(entries).toHaveLength(1);
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({ balance: 25 });
    });

    test('reusing an idempotency key with a different amount is a conflict that changes nothing', async () => {
      await store.grantCredits(ACCOUNT_A, { amount: 25, idempotencyKey: 'order_1' });

      const conflict = store.grantCredits(ACCOUNT_A, { amount: 30, idempotencyKey: 'order_1' });
      await expect(conflict).rejects.toMatchObject({
        name: 'BillingError',
        code: 'conflict',
      });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({ balance: 25 });
      expect(await store.listLedgerEntries(ACCOUNT_A)).toHaveLength(1);

      // The matching repeat still answers the original, even after other grants.
      await fund(db, ACCOUNT_A, 10);
      await expect(
        store.grantCredits(ACCOUNT_A, { amount: 25, idempotencyKey: 'order_1' }),
      ).resolves.toMatchObject({ repeated: true });
    });

    test('grants of different keys accumulate', async () => {
      await store.grantCredits(ACCOUNT_A, { amount: 25, idempotencyKey: 'a' });
      await store.grantCredits(ACCOUNT_A, { amount: 17, idempotencyKey: 'b' });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({ balance: 42 });
    });

    test.each([
      ['zero amount', { amount: 0 }],
      ['negative amount', { amount: -3 }],
      ['fractional amount', { amount: 1.5 }],
      ['bad account id', { amount: 5, bogus: true }],
    ] as const)('refuses %s before any statement runs', async (_, input) => {
      const accountId = 'bogus' in input ? 'not-an-account' : ACCOUNT_A;
      await expect(store.grantCredits(accountId, input)).rejects.toMatchObject({
        name: 'BillingError',
        code: 'invalid_input',
      });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toBeNull();
      expect(await store.listLedgerEntries(ACCOUNT_A)).toHaveLength(0);
    });
  });

  describe('reservations', () => {
    const RESERVATION = 'res:22222222-3333-4444-8555-666666666666';

    test('canonicalizes case-insensitive reservation ids for idempotency', async () => {
      await fund(db, ACCOUNT_A, 100);
      const first = await store.reserveCredits(ACCOUNT_A, {
        id: RESERVATION,
        amount: 30,
      });
      const repeat = await store.reserveCredits(ACCOUNT_A, {
        id: RESERVATION.toUpperCase(),
        amount: 30,
      });
      expect(first.repeated).toBe(false);
      expect(repeat.repeated).toBe(true);
      expect(repeat.reservation.id).toBe(RESERVATION);
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 70,
        reserved: 30,
      });
    });

    test('a reservation moves balance into reserved and is idempotent under its id', async () => {
      await fund(db, ACCOUNT_A, 100);
      const first = await store.reserveCredits(ACCOUNT_A, {
        id: RESERVATION,
        amount: 30,
        reference: 'generation run r1',
      });
      expect(first.repeated).toBe(false);
      expect(first.reservation).toMatchObject({
        id: RESERVATION,
        accountId: ACCOUNT_A,
        amount: 30,
        status: 'held',
      });
      expect(first.wallet).toMatchObject({ balance: 70, reserved: 30 });

      const repeat = await store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 30 });
      expect(repeat.repeated).toBe(true);
      expect(repeat.reservation.id).toBe(RESERVATION);
      expect(repeat.wallet).toMatchObject({ balance: 70, reserved: 30 });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 70,
        reserved: 30,
      });
    });

    test('reusing a reservation id with a different amount is a conflict', async () => {
      await fund(db, ACCOUNT_A, 100);
      await store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 30 });

      await expect(
        store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 50 }),
      ).rejects.toMatchObject({ name: 'BillingError', code: 'conflict' });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 70,
        reserved: 30,
      });
    });

    test('a reservation id minted for another account is refused as a conflict', async () => {
      await fund(db, ACCOUNT_A, 100);
      await store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 30 });

      // The other account neither learns of nor reuses the first's reservation.
      await expect(
        store.reserveCredits(ACCOUNT_B, { id: RESERVATION, amount: 30 }),
      ).rejects.toMatchObject({ name: 'BillingError', code: 'conflict' });
      await expect(store.getWallet(ACCOUNT_B)).resolves.toBeNull();
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 70,
        reserved: 30,
      });
    });

    test('a reservation beyond the balance is refused with nothing held', async () => {
      await fund(db, ACCOUNT_A, 20);
      await expect(
        store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 25 }),
      ).rejects.toMatchObject({ name: 'BillingError', code: 'insufficient_credits' });

      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 20,
        reserved: 0,
      });
      await expect(store.getReservation(ACCOUNT_A, RESERVATION)).resolves.toBeNull();
      expect(await store.listLedgerEntries(ACCOUNT_A)).toHaveLength(1);
    });

    test('a failed reserve does not consume the id: retrying after a top-up succeeds', async () => {
      await fund(db, ACCOUNT_A, 20);
      await expect(
        store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 25 }),
      ).rejects.toMatchObject({ code: 'insufficient_credits' });

      await fund(db, ACCOUNT_A, 10);
      await expect(
        store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 25 }),
      ).resolves.toMatchObject({ repeated: false, reservation: { status: 'held' } });
    });

    test('concurrent reserves of one wallet serialize and the over-spend loses', async () => {
      await fund(db, ACCOUNT_A, 30);
      // Issue both through one transaction queue the way a pool would, so the
      // guarded UPDATE of the second runs against the first's committed state.
      const first = store.reserveCredits(ACCOUNT_A, {
        id: 'res:33333333-4444-4555-8666-777777777777',
        amount: 30,
      });
      const second = store.reserveCredits(ACCOUNT_A, {
        id: 'res:44444444-5555-4666-8777-888888888888',
        amount: 30,
      });
      const results = await Promise.allSettled([first, second]);
      const settled = results.map((result) =>
        result.status === 'fulfilled' ? 'held' : (result.reason as BillingError).code,
      );
      expect(settled).toContain('held');
      expect(settled).toContain('insufficient_credits');
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 0,
        reserved: 30,
      });
    });

    test('reservations and wallets of other accounts are invisible', async () => {
      await fund(db, ACCOUNT_A, 50);
      await store.reserveCredits(ACCOUNT_A, { id: RESERVATION, amount: 10 });

      await expect(store.getReservation(ACCOUNT_B, RESERVATION)).resolves.toBeNull();
      expect(await store.listReservations(ACCOUNT_B)).toEqual([]);
      expect(await store.listLedgerEntries(ACCOUNT_B)).toEqual([]);
      await expect(store.captureReservation(ACCOUNT_B, RESERVATION)).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(store.releaseReservation(ACCOUNT_B, RESERVATION)).rejects.toMatchObject({
        code: 'not_found',
      });
      // Untouched by every refused call.
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 40,
        reserved: 10,
      });
    });
  });

  describe('capture and release', () => {
    const RESERVATION = 'res:55555555-6666-4777-8888-999999999999';

    beforeEach(async () => {
      await fund(db, ACCOUNT_A, 100);
      await store.reserveCredits(ACCOUNT_A, {
        id: RESERVATION,
        amount: 30,
        reference: 'generation run r1',
      });
    });

    test('capture settles the hold as one spend entry and leaves the balance alone', async () => {
      const result = await store.captureReservation(ACCOUNT_A, RESERVATION);
      expect(result.repeated).toBe(false);
      expect(result.reservation).toMatchObject({ status: 'captured', amount: 30 });
      expect(result.entry).toMatchObject({
        kind: 'spend',
        amount: 30,
        balanceAfter: 70,
        reservedAfter: 0,
        reservationId: RESERVATION,
        reference: 'generation run r1',
      });
      expect(result.wallet).toMatchObject({ balance: 70, reserved: 0 });
    });

    test('capturing twice answers the original spend entry', async () => {
      const first = await store.captureReservation(ACCOUNT_A, RESERVATION);
      const repeat = await store.captureReservation(ACCOUNT_A, RESERVATION);

      expect(repeat.repeated).toBe(true);
      expect(repeat.entry.id).toBe(first.entry.id);
      expect(repeat.wallet).toMatchObject({ balance: 70, reserved: 0 });
      const spends = (await store.listLedgerEntries(ACCOUNT_A)).filter(
        (entry) => entry.kind === 'spend',
      );
      expect(spends).toHaveLength(1);
    });

    test('a released reservation cannot be captured', async () => {
      await store.releaseReservation(ACCOUNT_A, RESERVATION);
      await expect(store.captureReservation(ACCOUNT_A, RESERVATION)).rejects.toMatchObject({
        name: 'BillingError',
        code: 'state',
      });
    });

    test('release returns the hold to the balance and repeats idempotently', async () => {
      const first = await store.releaseReservation(ACCOUNT_A, RESERVATION);
      expect(first.repeated).toBe(false);
      expect(first.reservation).toMatchObject({ status: 'released' });
      expect(first.wallet).toMatchObject({ balance: 100, reserved: 0 });

      const repeat = await store.releaseReservation(ACCOUNT_A, RESERVATION);
      expect(repeat.repeated).toBe(true);
      expect(repeat.wallet).toMatchObject({ balance: 100, reserved: 0 });
      // A release writes no ledger entry: ownership never changed.
      expect(await store.listLedgerEntries(ACCOUNT_A)).toHaveLength(1);
    });

    test('a captured reservation cannot be released', async () => {
      await store.captureReservation(ACCOUNT_A, RESERVATION);
      await expect(store.releaseReservation(ACCOUNT_A, RESERVATION)).rejects.toMatchObject({
        name: 'BillingError',
        code: 'state',
      });
      await expect(store.getWallet(ACCOUNT_A)).resolves.toMatchObject({
        balance: 70,
        reserved: 0,
      });
    });

    test('the full cycle keeps the wallet consistent with its ledger', async () => {
      await store.reserveCredits(ACCOUNT_A, {
        id: 'res:66666666-7777-4888-8999-aaaaaaaaaaaa',
        amount: 20,
      });
      await store.captureReservation(ACCOUNT_A, RESERVATION);
      await store.releaseReservation(ACCOUNT_A, 'res:66666666-7777-4888-8999-aaaaaaaaaaaa');
      await store.grantCredits(ACCOUNT_A, { amount: 5, idempotencyKey: 'topup_2' });

      const wallet = await store.getWallet(ACCOUNT_A);
      expect(wallet).toMatchObject({ balance: 75, reserved: 0 });

      // Entries are ownership changes (grants and spends) only; a hold or a
      // release moves the balance with no entry. Each entry still snapshots the
      // full wallet as it left it, so the trail reads back against the
      // reservations table:
      // grant 100 -> (100, 0); reserve 20; reserve 30; capture 30 -> (50, 20);
      // release 20; grant 5 -> (75, 0).
      const entries = await store.listLedgerEntries(ACCOUNT_A);
      expect(
        entries.map((entry) => [entry.kind, entry.amount, entry.balanceAfter, entry.reservedAfter]),
      ).toEqual([
        ['grant', 5, 75, 0],
        ['spend', 30, 50, 20],
        ['grant', 100, 100, 0],
      ]);
      expect(await store.listLedgerEntries(ACCOUNT_A, { limit: 200 })).toHaveLength(3);
    });
  });

  describe('listings', () => {
    test('reservations list newest first and filter by status', async () => {
      await fund(db, ACCOUNT_A, 100);
      const ids = [
        'res:77777777-8888-4999-8aaa-bbbbbbbbbbbb',
        'res:88888888-9999-4aaa-8bbb-cccccccccccc',
      ];
      await store.reserveCredits(ACCOUNT_A, { id: ids[0]!, amount: 10 });
      await store.reserveCredits(ACCOUNT_A, { id: ids[1]!, amount: 20 });
      await store.captureReservation(ACCOUNT_A, ids[0]!);

      const all = await store.listReservations(ACCOUNT_A);
      expect(all.map((reservation) => reservation.id)).toEqual([...ids].reverse());
      expect(await store.listReservations(ACCOUNT_A, { status: 'held' })).toEqual([
        expect.objectContaining({ id: ids[1], status: 'held' }),
      ]);
      expect(await store.listReservations(ACCOUNT_A, { status: 'captured' })).toEqual([
        expect.objectContaining({ id: ids[0], status: 'captured' }),
      ]);
    });

    test('ledger entries page by cursor and clamp the limit', async () => {
      for (let i = 0; i < 5; i += 1) {
        await fund(db, ACCOUNT_A, 10);
      }
      const entries = await store.listLedgerEntries(ACCOUNT_A);
      expect(entries).toHaveLength(5);
      expect(entries.map((entry) => Number(entry.amount))).toEqual([10, 10, 10, 10, 10]);

      const page = await store.listLedgerEntries(ACCOUNT_A, {
        before: entries[1]!.id,
        limit: 2,
      });
      expect(page).toHaveLength(2);
      expect(page.map((entry) => entry.id)).toEqual([entries[2]!.id, entries[3]!.id]);

      await expect(
        store.listLedgerEntries(ACCOUNT_A, { before: 'not-a-number' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      await expect(
        store.listLedgerEntries(ACCOUNT_A, { before: '999999999999999999999999999999999999' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      await expect(store.listLedgerEntries(ACCOUNT_A, { limit: 0 })).resolves.toHaveLength(1);
      await expect(store.listLedgerEntries(ACCOUNT_A, { limit: Number.NaN })).rejects.toMatchObject(
        {
          code: 'invalid_input',
        },
      );
    });

    test('an unknown reservation status filter is invalid input', async () => {
      await expect(
        store.listReservations(ACCOUNT_A, { status: 'expired' as 'held' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    });
  });

  test('expiresAt is stored advisory and never enforced by the store itself', async () => {
    await fund(db, ACCOUNT_A, 100);
    const expiresAt = new Date(clock - 60_000);
    const { reservation } = await store.reserveCredits(ACCOUNT_A, {
      id: 'res:99999999-aaaa-4bbb-8ccc-dddddddddddd',
      amount: 10,
      expiresAt,
    });
    expect(reservation.expiresAt).toBe(expiresAt.toISOString());
    // A long-expired hold still captures: reaping is a caller's decision.
    await expect(
      store.captureReservation(ACCOUNT_A, 'res:99999999-aaaa-4bbb-8ccc-dddddddddddd'),
    ).resolves.toMatchObject({ reservation: { status: 'captured' } });
  });

  test('construction refuses a missing transaction hook', () => {
    expect(() => new PgBillingStore(db, {} as PgBillingStoreOptions)).toThrow(
      /withTransaction is required/,
    );
  });
});
