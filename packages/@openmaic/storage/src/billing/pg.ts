/**
 * PostgreSQL backend for the billing primitives: account-scoped wallets, an
 * append-only ledger, and idempotent reservations, in fixed integer credit
 * units. The backend imports no database driver; a host supplies a queryable
 * and a `withTransaction` exactly like the runtime backend takes them.
 *
 * ## Invariants and how the SQL holds them
 *
 * - **The wallet row is the only authority on spendable credit.** Every
 *   balance move is one guarded `UPDATE ... WHERE balance >= $n` (or
 *   `reserved >= $n`) inside the caller's transaction, so two concurrent
 *   reserves serialize on the row lock and the loser sees the guard fail —
 *   never a negative balance. `CHECK (balance >= 0)` and `CHECK (reserved >= 0)`
 *   back the guard at the schema level.
 * - **The ledger is append-only.** Entries are ever only inserted; there is no
 *   update or delete path. Entries record ownership changes only (a grant or a
 *   final spend — a hold or a release moves credits with no entry, and is
 *   audited from the reservations table instead). Each entry still stores the
 *   wallet projection as it left it (`balance_after`, `reserved_after`), so a
 *   wallet's history reads back by joining the two tables, without trusting
 *   the wallet's current row.
 * - **Idempotency is enforced by the database, not by a prior read.** A grant's
 *   idempotency key is a partial unique index on the ledger; a reservation's id
 *   is its primary key. The insert carries `ON CONFLICT DO NOTHING`, and a
 *   repeat is recognized by the empty result and resolved with a plain read of
 *   the winner — no exception is taken on the idempotency path, so the
 *   transaction stays usable (a failed statement would abort it) and a retried
 *   call can never double-apply, including against another process that wins
 *   the same race.
 * - **Lock ordering.** Operations that touch both a reservation and a wallet
 *   insert or lock the reservation first, then lock the wallet. A reserve
 *   inserts its reservation before taking the wallet lock; capture/release flip
 *   the reservation (`held` → terminal, which locks the row and gates the
 *   wallet move) before touching the wallet. This common order means a repeat
 *   reserve cannot hold a wallet while waiting on a capture's reservation row.
 *   Grants touch only the wallet.
 * - **Account isolation.** Every statement filters by the validated account id;
 *   a row of another account answers as missing (`not_found`), and a
 *   reservation id reused across accounts is refused as `conflict` rather than
 *   answered with the other account's reservation.
 *
 * Account ids are the host's `acct:<uuid>` values (see `./types.ts`); the
 * tables hold no foreign key into the account tables, so this schema store
 * provisions and upgrades independently of the account-auth one.
 */
import type { Queryable, WithTransaction } from '../runtime/pg.js';
import { applySchemaMigrations, type SchemaMigrationSet } from '../pg-migrations.js';
import {
  BillingError,
  isBillingAccountId,
  isBillingAmount,
  isBillingIdempotencyKey,
  isBillingReservationId,
  type BillingLedgerEntry,
  type BillingLedgerKind,
  type BillingReservation,
  type BillingReservationStatus,
  type BillingStore,
  type BillingWallet,
  type CaptureReservationResult,
  type GrantCreditsInput,
  type GrantCreditsResult,
  type ListBillingLedgerOptions,
  type ListBillingReservationsOptions,
  type ReleaseReservationResult,
  type ReserveCreditsInput,
  type ReserveCreditsResult,
} from './types.js';

export type { QueryResult, Queryable, WithTransaction } from '../runtime/pg.js';

/** Pinned default schema for the PostgreSQL billing backend (baseline only). */
export const BILLING_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS billing_wallets (
  account_id TEXT PRIMARY KEY,
  balance BIGINT NOT NULL DEFAULT 0,
  reserved BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT billing_wallets_balance_nonnegative CHECK (balance >= 0),
  CONSTRAINT billing_wallets_reserved_nonnegative CHECK (reserved >= 0)
);

CREATE TABLE IF NOT EXISTS billing_ledger_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  reserved_after BIGINT NOT NULL,
  idempotency_key TEXT,
  reference TEXT,
  reservation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT billing_ledger_entries_kind_known CHECK (kind IN ('grant','spend')),
  CONSTRAINT billing_ledger_entries_amount_positive CHECK (amount > 0),
  CONSTRAINT billing_ledger_entries_balance_nonnegative CHECK (balance_after >= 0),
  CONSTRAINT billing_ledger_entries_reserved_nonnegative CHECK (reserved_after >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_ledger_entries_idempotency_idx
  ON billing_ledger_entries (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS billing_ledger_entries_account_idx
  ON billing_ledger_entries (account_id, id);

CREATE TABLE IF NOT EXISTS billing_reservations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  amount BIGINT NOT NULL,
  status TEXT NOT NULL,
  reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  CONSTRAINT billing_reservations_amount_positive CHECK (amount > 0),
  CONSTRAINT billing_reservations_status_known CHECK (status IN ('held','captured','released'))
);

CREATE INDEX IF NOT EXISTS billing_reservations_account_status_idx
  ON billing_reservations (account_id, status, created_at);
`;

/** The billing backend's migrations, recorded under the store `billing`. */
export const BILLING_PG_MIGRATIONS: SchemaMigrationSet = {
  store: 'billing',
  migrations: [{ version: 1, name: 'baseline', up: BILLING_PG_SCHEMA, transaction: false }],
};

/**
 * Create the billing tables, or bring an existing database up to date, by
 * applying the pending {@link BILLING_PG_MIGRATIONS}. Safe to call on every
 * start; a schema change is a new migration.
 */
export async function ensureBillingSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, BILLING_PG_MIGRATIONS);
}

export interface PgBillingStoreOptions {
  /**
   * On every mutating call, checks out a fresh connection, opens a
   * transaction, pins every statement in `body` to it, then commits or rolls
   * back and releases it. `(body) => body(sharedClient)` is not valid:
   * concurrent calls would interleave within one transaction.
   */
  withTransaction: WithTransaction;
  /** Test seam; production callers normally use the default clock. */
  now?: () => Date;
}

interface WalletRow extends Record<string, unknown> {
  account_id: string;
  balance: string | number;
  reserved: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface LedgerRow extends Record<string, unknown> {
  id: string | number;
  account_id: string;
  kind: string;
  amount: string | number;
  balance_after: string | number;
  reserved_after: string | number;
  idempotency_key: string | null;
  reference: string | null;
  reservation_id: string | null;
  created_at: Date | string;
}

interface ReservationRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  amount: string | number;
  status: string;
  reference: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  expires_at: Date | string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapWallet(row: WalletRow): BillingWallet {
  return {
    accountId: row.account_id,
    balance: Number(row.balance),
    reserved: Number(row.reserved),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapLedgerEntry(row: LedgerRow): BillingLedgerEntry {
  return {
    id: String(row.id),
    accountId: row.account_id,
    kind: row.kind as BillingLedgerKind,
    amount: Number(row.amount),
    balanceAfter: Number(row.balance_after),
    reservedAfter: Number(row.reserved_after),
    idempotencyKey: row.idempotency_key,
    reference: row.reference,
    reservationId: row.reservation_id,
    createdAt: toIso(row.created_at),
  };
}

function mapReservation(row: ReservationRow): BillingReservation {
  return {
    id: row.id,
    accountId: row.account_id,
    amount: Number(row.amount),
    status: row.status as BillingReservationStatus,
    reference: row.reference,
    expiresAt: row.expires_at === null ? null : toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function assertAccountId(accountId: unknown): string {
  if (!isBillingAccountId(accountId)) {
    throw new BillingError(
      'invalid_input',
      `account id must match acct:<uuid v4>, got ${JSON.stringify(accountId)}`,
    );
  }
  // The validator accepts either case for interoperability with UUID parsers,
  // but the database keys are text and comparisons are case-sensitive. Store
  // one canonical spelling so an upper-case presentation cannot split a
  // wallet into a second account.
  return accountId.toLowerCase();
}

function assertAmount(value: unknown, label: string): number {
  if (!isBillingAmount(value)) {
    throw new BillingError('invalid_input', `${label} must be a positive safe integer`);
  }
  return value;
}

function assertReservationId(value: unknown): string {
  if (!isBillingReservationId(value)) {
    throw new BillingError(
      'invalid_input',
      `reservation id must match res:<uuid v4>, got ${JSON.stringify(value)}`,
    );
  }
  // Reservation ids are UUID-shaped and validated case-insensitively, while
  // PostgreSQL TEXT keys compare case-sensitively. Canonicalize them before
  // using them as the idempotency key.
  return value.toLowerCase();
}

function readOptionalIdempotencyKey(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isBillingIdempotencyKey(value)) {
    throw new BillingError(
      'invalid_input',
      `idempotencyKey must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function readOptionalReference(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new BillingError('invalid_input', 'reference must be a string of 1..512 characters');
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new BillingError(
        'invalid_input',
        'reference must not contain NUL bytes or unpaired UTF-16 surrogates',
      );
    }
  }
  return value;
}

function readOptionalExpiresAt(value: unknown): Date | null {
  if (value === undefined) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new BillingError('invalid_input', 'expiresAt must be a valid Date');
  }
  return value;
}

function clampLimit(value: number | undefined): number {
  if (value !== undefined && !Number.isFinite(value)) {
    throw new BillingError('invalid_input', 'limit must be a finite number');
  }
  return Math.min(Math.max(Math.trunc(value ?? 50), 1), 200);
}

function readLedgerCursor(value: unknown): string {
  const cursor = String(value);
  if (!/^\d+$/.test(cursor)) {
    throw new BillingError('invalid_input', 'before must be a ledger entry id');
  }
  try {
    const parsed = BigInt(cursor);
    if (parsed < BigInt(1) || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('out of range');
    }
  } catch {
    throw new BillingError('invalid_input', 'before must be a safe ledger entry id');
  }
  return cursor;
}

const BILLING_RESERVATION_STATUS_SET: ReadonlySet<string> = new Set([
  'held',
  'captured',
  'released',
]);

export class PgBillingStore implements BillingStore {
  private readonly queryable: Queryable;
  private readonly transactionHook: WithTransaction;
  private readonly now: () => Date;

  constructor(queryable: Queryable, options: PgBillingStoreOptions) {
    if (typeof options?.withTransaction !== 'function') {
      throw new Error(
        '@openmaic/storage: withTransaction is required and must pin a fresh connection and ' +
          'transaction for every call; reusing a shared client lets concurrent transactions ' +
          'interleave',
      );
    }
    this.queryable = queryable;
    this.transactionHook = options.withTransaction;
    this.now = options.now ?? (() => new Date());
  }

  private async transaction<T>(body: (queryable: Queryable) => Promise<T>): Promise<T> {
    return this.transactionHook(body);
  }

  /**
   * Create the wallet row when absent and take its row lock, so the balance
   * move that follows is serialized against every other writer of the account.
   */
  private async lockWallet(
    queryable: Queryable,
    accountId: string,
  ): Promise<{ balance: number; reserved: number }> {
    await queryable.query(
      `INSERT INTO billing_wallets (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING`,
      [accountId],
    );
    const result = await queryable.query<WalletRow>(
      `SELECT account_id, balance, reserved, created_at, updated_at
         FROM billing_wallets
        WHERE account_id = $1
        FOR UPDATE`,
      [accountId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new BillingError('state', `wallet of ${JSON.stringify(accountId)} vanished mid-write`);
    }
    return { balance: Number(row.balance), reserved: Number(row.reserved) };
  }

  async getWallet(accountId: string): Promise<BillingWallet | null> {
    accountId = assertAccountId(accountId);
    const result = await this.queryable.query<WalletRow>(
      `SELECT account_id, balance, reserved, created_at, updated_at
         FROM billing_wallets
        WHERE account_id = $1`,
      [accountId],
    );
    return result.rows[0] ? mapWallet(result.rows[0]) : null;
  }

  async grantCredits(accountId: string, input: GrantCreditsInput): Promise<GrantCreditsResult> {
    accountId = assertAccountId(accountId);
    const amount = assertAmount(input.amount, 'amount');
    const idempotencyKey = readOptionalIdempotencyKey(input.idempotencyKey);
    const reference = readOptionalReference(input.reference);
    const createdAt = this.now();
    return this.transaction(async (queryable) => {
      const wallet = await this.lockWallet(queryable, accountId);
      const balanceAfter = wallet.balance + amount;
      if (!Number.isSafeInteger(balanceAfter)) {
        throw new BillingError('invalid_input', 'the grant would overflow the wallet balance');
      }
      // ON CONFLICT DO NOTHING, never a caught unique violation: a failed
      // statement would abort the transaction and make the re-read below
      // impossible. The conflict target is the partial unique index, so a
      // NULL-keyed grant (the common one) takes the fast path untouched.
      const inserted = await queryable.query<LedgerRow>(
        `INSERT INTO billing_ledger_entries
           (account_id, kind, amount, balance_after, reserved_after,
            idempotency_key, reference, created_at)
         VALUES ($1, 'grant', $2, $3, $4, $5, $6, $7)
         ON CONFLICT (account_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [accountId, amount, balanceAfter, wallet.reserved, idempotencyKey, reference, createdAt],
      );
      const entry = inserted.rows[0];
      if (!entry) {
        // The key was used before: answer the original entry, credit nothing.
        const existing = await queryable.query<LedgerRow>(
          `SELECT * FROM billing_ledger_entries
            WHERE account_id = $1 AND idempotency_key = $2`,
          [accountId, idempotencyKey],
        );
        const prior = existing.rows[0];
        if (!prior) {
          throw new BillingError(
            'state',
            `idempotency key ${JSON.stringify(idempotencyKey)} lost its ledger entry mid-write`,
          );
        }
        if (Number(prior.amount) !== amount || prior.kind !== 'grant') {
          throw new BillingError(
            'conflict',
            `idempotency key ${JSON.stringify(idempotencyKey)} was already used for a ` +
              `${prior.kind} of ${String(prior.amount)} credit units, not a grant of ${amount}`,
          );
        }
        return {
          wallet: mapWallet(await this.readLockedWallet(queryable, accountId)),
          entry: mapLedgerEntry(prior),
          repeated: true,
        };
      }
      const updated = await queryable.query<WalletRow>(
        `UPDATE billing_wallets
            SET balance = $2, updated_at = $3
          WHERE account_id = $1
          RETURNING account_id, balance, reserved, created_at, updated_at`,
        [accountId, balanceAfter, createdAt],
      );
      return {
        wallet: mapWallet(updated.rows[0]!),
        entry: mapLedgerEntry(entry),
        repeated: false,
      };
    });
  }

  /**
   * Re-read the wallet row while still holding its lock. Used on an
   * idempotent-repeat path, where the wallet must not change but the caller
   * still gets its authoritative state.
   */
  private async readLockedWallet(queryable: Queryable, accountId: string): Promise<WalletRow> {
    const result = await queryable.query<WalletRow>(
      `SELECT account_id, balance, reserved, created_at, updated_at
         FROM billing_wallets
        WHERE account_id = $1
        FOR UPDATE`,
      [accountId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new BillingError('state', `wallet of ${JSON.stringify(accountId)} vanished mid-write`);
    }
    return row;
  }

  async reserveCredits(
    accountId: string,
    input: ReserveCreditsInput,
  ): Promise<ReserveCreditsResult> {
    accountId = assertAccountId(accountId);
    const id = assertReservationId(input.id);
    const amount = assertAmount(input.amount, 'amount');
    const reference = readOptionalReference(input.reference);
    const expiresAt = readOptionalExpiresAt(input.expiresAt);
    const now = this.now();
    return this.transaction(async (queryable) => {
      // Take the reservation row before the wallet row. Capture and release use
      // the same order; doing the wallet lock first here lets a repeated reserve
      // deadlock with a terminal transition that already flipped this row.
      const inserted = await queryable
        .query<ReservationRow>(
          `INSERT INTO billing_reservations (id, account_id, amount, status, reference, expires_at)
           VALUES ($1, $2, $3, 'held', $4, $5)
           ON CONFLICT (id) DO NOTHING
           RETURNING *`,
          [id, accountId, amount, reference, expiresAt],
        )
        .then((result) => result.rows[0]);
      if (!inserted) {
        // Lock the existing reservation before taking the wallet lock. The
        // account check deliberately happens after the lock but before reading
        // any wallet state, so a foreign reservation remains indistinguishable
        // from a conflict without leaking its amount or status.
        const existing = await queryable.query<ReservationRow>(
          `SELECT * FROM billing_reservations WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const prior = existing.rows[0];
        if (!prior) {
          throw new BillingError('state', `reservation ${JSON.stringify(id)} vanished mid-write`);
        }
        if (prior.account_id !== accountId) {
          throw new BillingError(
            'conflict',
            `reservation ${JSON.stringify(id)} belongs to another account`,
          );
        }
        if (Number(prior.amount) !== amount) {
          throw new BillingError(
            'conflict',
            `reservation ${JSON.stringify(id)} was already made for ` +
              `${String(prior.amount)} credit units, not ${amount}`,
          );
        }
        return {
          wallet: mapWallet(await this.readLockedWallet(queryable, accountId)),
          reservation: mapReservation(prior),
          repeated: true,
        };
      }

      // The reservation row is already held by this transaction. Lock the
      // wallet second, and make the guarded move the whole solvency check: the
      // UPDATE fails when the balance cannot cover the hold, and its row lock
      // serializes concurrent reserves so exactly one can spend those units.
      const wallet = await this.lockWallet(queryable, accountId);
      const updated = await queryable.query<WalletRow>(
        `UPDATE billing_wallets
            SET balance = balance - $2, reserved = reserved + $2, updated_at = $3
          WHERE account_id = $1 AND balance >= $2
          RETURNING account_id, balance, reserved, created_at, updated_at`,
        [accountId, amount, now],
      );
      if (!updated.rows[0]) {
        throw new BillingError(
          'insufficient_credits',
          `wallet of ${JSON.stringify(accountId)} cannot reserve ${amount} credit units ` +
            `against a balance of ${wallet.balance}`,
        );
      }
      return {
        wallet: mapWallet(updated.rows[0]),
        reservation: mapReservation(inserted),
        repeated: false,
      };
    });
  }

  async captureReservation(
    accountId: string,
    reservationId: string,
  ): Promise<CaptureReservationResult> {
    accountId = assertAccountId(accountId);
    reservationId = assertReservationId(reservationId);
    const now = this.now();
    return this.transaction(async (queryable) => {
      // Flip first: the reservation row lock serializes competing captures, and
      // only a row that actually flipped releases any hold into a spend.
      const flipped = await queryable.query<ReservationRow>(
        `UPDATE billing_reservations
            SET status = 'captured', updated_at = $3
          WHERE id = $1 AND account_id = $2 AND status = 'held'
          RETURNING *`,
        [reservationId, accountId, now],
      );
      const held = flipped.rows[0];
      if (held) {
        const amount = Number(held.amount);
        const updated = await queryable.query<WalletRow>(
          `UPDATE billing_wallets
              SET reserved = reserved - $2, updated_at = $3
            WHERE account_id = $1 AND reserved >= $2
            RETURNING account_id, balance, reserved, created_at, updated_at`,
          [accountId, amount, now],
        );
        if (!updated.rows[0]) {
          throw new BillingError(
            'state',
            `wallet of ${JSON.stringify(accountId)} no longer holds ${amount} reserved credit ` +
              'units for this reservation; the wallet and its reservations have diverged',
          );
        }
        const entry = await queryable.query<LedgerRow>(
          `INSERT INTO billing_ledger_entries
             (account_id, kind, amount, balance_after, reserved_after,
              reference, reservation_id, created_at)
           VALUES ($1, 'spend', $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            accountId,
            amount,
            Number(updated.rows[0].balance),
            Number(updated.rows[0].reserved),
            held.reference,
            reservationId,
            now,
          ],
        );
        return {
          wallet: mapWallet(updated.rows[0]),
          reservation: mapReservation(held),
          entry: mapLedgerEntry(entry.rows[0]!),
          repeated: false,
        };
      }
      // Nothing flipped: find out why, without leaking another account's row.
      const current = await queryable.query<ReservationRow>(
        `SELECT * FROM billing_reservations WHERE id = $1 AND account_id = $2`,
        [reservationId, accountId],
      );
      const reservation = current.rows[0];
      if (!reservation) throw new BillingError('not_found', `no reservation ${reservationId}`);
      if (reservation.status === 'captured') {
        const entry = await queryable.query<LedgerRow>(
          `SELECT * FROM billing_ledger_entries
            WHERE account_id = $1 AND reservation_id = $2 AND kind = 'spend'
            ORDER BY id
            LIMIT 1`,
          [accountId, reservationId],
        );
        const spend = entry.rows[0];
        if (!spend) {
          throw new BillingError(
            'state',
            `reservation ${reservationId} is captured but its spend entry is missing`,
          );
        }
        const wallet = await this.readLockedWallet(queryable, accountId);
        return {
          wallet: mapWallet(wallet),
          reservation: mapReservation(reservation),
          entry: mapLedgerEntry(spend),
          repeated: true,
        };
      }
      throw new BillingError(
        'state',
        `reservation ${reservationId} was released and cannot be captured`,
      );
    });
  }

  async releaseReservation(
    accountId: string,
    reservationId: string,
  ): Promise<ReleaseReservationResult> {
    accountId = assertAccountId(accountId);
    reservationId = assertReservationId(reservationId);
    const now = this.now();
    return this.transaction(async (queryable) => {
      const flipped = await queryable.query<ReservationRow>(
        `UPDATE billing_reservations
            SET status = 'released', updated_at = $3
          WHERE id = $1 AND account_id = $2 AND status = 'held'
          RETURNING *`,
        [reservationId, accountId, now],
      );
      const held = flipped.rows[0];
      if (held) {
        const amount = Number(held.amount);
        const updated = await queryable.query<WalletRow>(
          `UPDATE billing_wallets
              SET balance = balance + $2, reserved = reserved - $2, updated_at = $3
            WHERE account_id = $1 AND reserved >= $2
            RETURNING account_id, balance, reserved, created_at, updated_at`,
          [accountId, amount, now],
        );
        if (!updated.rows[0]) {
          throw new BillingError(
            'state',
            `wallet of ${JSON.stringify(accountId)} no longer holds ${amount} reserved credit ` +
              'units for this reservation; the wallet and its reservations have diverged',
          );
        }
        return {
          wallet: mapWallet(updated.rows[0]),
          reservation: mapReservation(held),
          repeated: false,
        };
      }
      const current = await queryable.query<ReservationRow>(
        `SELECT * FROM billing_reservations WHERE id = $1 AND account_id = $2`,
        [reservationId, accountId],
      );
      const reservation = current.rows[0];
      if (!reservation) throw new BillingError('not_found', `no reservation ${reservationId}`);
      if (reservation.status === 'released') {
        return {
          wallet: mapWallet(await this.readLockedWallet(queryable, accountId)),
          reservation: mapReservation(reservation),
          repeated: true,
        };
      }
      throw new BillingError(
        'state',
        `reservation ${reservationId} was captured and cannot be released`,
      );
    });
  }

  async getReservation(
    accountId: string,
    reservationId: string,
  ): Promise<BillingReservation | null> {
    accountId = assertAccountId(accountId);
    reservationId = assertReservationId(reservationId);
    const result = await this.queryable.query<ReservationRow>(
      `SELECT * FROM billing_reservations WHERE id = $1 AND account_id = $2`,
      [reservationId, accountId],
    );
    return result.rows[0] ? mapReservation(result.rows[0]) : null;
  }

  async listReservations(
    accountId: string,
    options: ListBillingReservationsOptions = {},
  ): Promise<BillingReservation[]> {
    accountId = assertAccountId(accountId);
    const limit = clampLimit(options.limit);
    const params: unknown[] = [accountId, limit];
    let statusFilter = '';
    if (options.status !== undefined) {
      if (!BILLING_RESERVATION_STATUS_SET.has(options.status)) {
        throw new BillingError(
          'invalid_input',
          `unknown reservation status ${JSON.stringify(options.status)}`,
        );
      }
      params.push(options.status);
      statusFilter = ` AND status = $${params.length}`;
    }
    const result = await this.queryable.query<ReservationRow>(
      `SELECT * FROM billing_reservations
        WHERE account_id = $1${statusFilter}
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      params,
    );
    return result.rows.map(mapReservation);
  }

  async listLedgerEntries(
    accountId: string,
    options: ListBillingLedgerOptions = {},
  ): Promise<BillingLedgerEntry[]> {
    accountId = assertAccountId(accountId);
    const limit = clampLimit(options.limit);
    const params: unknown[] = [accountId, limit];
    let cursor = '';
    if (options.before !== undefined) {
      const before = readLedgerCursor(options.before);
      params.push(before);
      cursor = ` AND id < $${params.length}::bigint`;
    }
    const result = await this.queryable.query<LedgerRow>(
      `SELECT * FROM billing_ledger_entries
        WHERE account_id = $1${cursor}
        ORDER BY id DESC
        LIMIT $2`,
      params,
    );
    return result.rows.map(mapLedgerEntry);
  }
}
