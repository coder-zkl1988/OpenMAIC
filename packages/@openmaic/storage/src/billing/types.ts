/**
 * Provider-neutral billing primitives: wallet, append-only ledger, and
 * idempotent generation reservations over fixed integer credit units.
 *
 * The module knows nothing about money, payment providers, or what a credit is
 * worth. Everything is counted in integer credit units (`amount` fields), so
 * no floating-point rounding can lose a unit, and every mutating operation is
 * expressed against a wallet row guarded by the database, never by a
 * read-check-write in the client.
 *
 * Accounts are the host's (`acct:<uuid>`, the ids the account auth mints and
 * the `accounts` table stores). This module treats them as opaque strings,
 * validates their shape, and scopes every row and every query by them, but it
 * deliberately holds no foreign key into the account tables: billing is its
 * own schema store (see `./pg.ts`), provisioned lazily like the other stores,
 * and the account-auth schema comment reserves billing state to stores like
 * this one.
 */

/**
 * The account id shape this module accepts: `acct:` and a lowercase
 * hexadecimal v4 UUID, matching what the account auth mints. Compared
 * case-insensitively, like the auth seam reads it.
 */
const BILLING_ACCOUNT_ID_PATTERN =
  /^acct:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The id patterns a caller may mint for its own idempotency keys. */
const RESERVATION_ID_PATTERN =
  /^res:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Whether `value` is an account id this module accepts. */
export function isBillingAccountId(value: unknown): value is string {
  return typeof value === 'string' && BILLING_ACCOUNT_ID_PATTERN.test(value);
}

/** Whether `value` is a reservation id this module accepts. */
export function isBillingReservationId(value: unknown): value is string {
  return typeof value === 'string' && RESERVATION_ID_PATTERN.test(value);
}

/** Whether `value` is an idempotency key this module accepts. */
export function isBillingIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY_PATTERN.test(value);
}

/**
 * Whether `value` is a credit amount: a positive safe integer. Amounts are
 * always positive; direction is the operation's, never the sign's, so a
 * negative amount can never smuggle a withdrawal through a grant.
 */
export function isBillingAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** The error codes a {@link BillingError} carries. */
export type BillingErrorCode =
  /** An argument failed validation before any statement ran. */
  | 'invalid_input'
  /** The wallet could not cover a reservation. Nothing was held. */
  | 'insufficient_credits'
  /** No such row for this account. Never answered for another account's row. */
  | 'not_found'
  /** An idempotency key or reservation id was reused with different facts. */
  | 'conflict'
  /** The row exists but its state forbids the transition (capture of a release). */
  | 'state';

/** The error a billing store raises as policy rather than as a fault. */
export class BillingError extends Error {
  override readonly name = 'BillingError';

  constructor(
    readonly code: BillingErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`@openmaic/storage: ${message}`, options);
  }
}

/** The directions a ledger entry records. Amounts stay positive either way. */
export const BILLING_LEDGER_KINDS = ['grant', 'spend'] as const;
export type BillingLedgerKind = (typeof BILLING_LEDGER_KINDS)[number];

/**
 * The life cycle of a reservation. `held` moves credits from the wallet's
 * balance into its reserved pool; `captured` turns a hold into the final spend
 * entry; `released` returns the hold to the balance. All transitions are
 * one-way, and every one is idempotent to a repeat.
 */
export const BILLING_RESERVATION_STATUSES = ['held', 'captured', 'released'] as const;
export type BillingReservationStatus = (typeof BILLING_RESERVATION_STATUSES)[number];

/** The wallet projection for one account: spendable and held credit units. */
export interface BillingWallet {
  readonly accountId: string;
  /** Credit units available to spend or reserve (excludes `reserved`). */
  readonly balance: number;
  /** Credit units held by open (`held`) reservations. */
  readonly reserved: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One immutable entry of the append-only ledger. Never updated or deleted. */
export interface BillingLedgerEntry {
  /** Monotonic per-database identity, exposed as text to stay lossless in JS. */
  readonly id: string;
  readonly accountId: string;
  readonly kind: BillingLedgerKind;
  /** Credit units this entry moved; always positive. */
  readonly amount: number;
  /** The wallet projection as this entry left it. */
  readonly balanceAfter: number;
  readonly reservedAfter: number;
  /** The caller's idempotency key, when the entry was made with one. */
  readonly idempotencyKey: string | null;
  /** Free-form, provider-neutral label of what the entry is for. */
  readonly reference: string | null;
  /** The reservation a `spend` settled, when there was one. */
  readonly reservationId: string | null;
  readonly createdAt: string;
}

/** One generation reservation. */
export interface BillingReservation {
  readonly id: string;
  readonly accountId: string;
  /** Credit units held; invariant while `held`, historical afterwards. */
  readonly amount: number;
  readonly status: BillingReservationStatus;
  /** Free-form, provider-neutral label of what the reservation is for. */
  readonly reference: string | null;
  /** When a still-`held` reservation is eligible for the generation reaper. */
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Input of {@link BillingStore.grantCredits}. */
export interface GrantCreditsInput {
  /** Credit units to add; a positive safe integer. */
  readonly amount: number;
  /**
   * Makes the grant idempotent: repeating it with the same key and amount
   * answers the first entry and credits nothing further; reusing it with a
   * different amount raises `conflict`.
   */
  readonly idempotencyKey?: string;
  /** Free-form label recorded on the entry. */
  readonly reference?: string;
}

/** Outcome of {@link BillingStore.grantCredits}. */
export interface GrantCreditsResult {
  readonly wallet: BillingWallet;
  readonly entry: BillingLedgerEntry;
  /** `true` when an earlier call with the same idempotency key won. */
  readonly repeated: boolean;
}

/** Input of {@link BillingStore.reserveCredits}. */
export interface ReserveCreditsInput {
  /**
   * The reservation's id, minted by the caller, which makes the reserve
   * idempotent: a repeat answers the first reservation without holding again.
   */
  readonly id: string;
  /** Credit units to hold; a positive safe integer. */
  readonly amount: number;
  /** Free-form label recorded on the reservation and on its eventual spend. */
  readonly reference?: string;
  /** When a still-`held` reservation becomes eligible for a reaper. */
  readonly expiresAt?: Date;
}

/** Outcome of {@link BillingStore.reserveCredits}. */
export interface ReserveCreditsResult {
  readonly wallet: BillingWallet;
  readonly reservation: BillingReservation;
  /** `true` when an earlier call with the same reservation id won. */
  readonly repeated: boolean;
}

/** Outcome of {@link BillingStore.captureReservation}. */
export interface CaptureReservationResult {
  readonly wallet: BillingWallet;
  readonly reservation: BillingReservation;
  /** The `spend` entry the capture wrote (the original, on a repeat). */
  readonly entry: BillingLedgerEntry;
  /** `true` when the reservation had already been captured. */
  readonly repeated: boolean;
}

/** Outcome of {@link BillingStore.releaseReservation}. */
export interface ReleaseReservationResult {
  readonly wallet: BillingReservationWallet;
  readonly reservation: BillingReservation;
  /** `true` when the reservation had already been released. */
  readonly repeated: boolean;
}

/** The wallet shape, aliased so consumers need not import two names for one interface. */
export type BillingReservationWallet = BillingWallet;

/** Options of {@link BillingStore.listLedgerEntries}. */
export interface ListBillingLedgerOptions {
  /** Maximum entries; clamped to 1..200, default 50. */
  readonly limit?: number;
  /** Return entries older than this ledger entry id (exclusive cursor). */
  readonly before?: string;
}

/** Options of {@link BillingStore.listReservations}. */
export interface ListBillingReservationsOptions {
  /** Keep only reservations in this status. */
  readonly status?: BillingReservationStatus;
  /** Maximum reservations; clamped to 1..200, default 50. */
  readonly limit?: number;
}

/**
 * The account-scoped billing surface. Every method takes the account id as its
 * first argument and answers only rows of that account: a foreign id is
 * indistinguishable from a missing one (`not_found`), so a caller that holds a
 * verified account learns nothing about any other.
 *
 * Mutating methods run inside the store's `withTransaction`, so a host can pin
 * them to its own transaction by constructing the store against it; reads run
 * on the plain queryable.
 */
export interface BillingStore {
  /** The account's wallet, or `null` before its first grant. */
  getWallet(accountId: string): Promise<BillingWallet | null>;

  /** Add credit units. Idempotent under `idempotencyKey`. */
  grantCredits(accountId: string, input: GrantCreditsInput): Promise<GrantCreditsResult>;

  /** Hold credit units for a generation. Idempotent under `input.id`. */
  reserveCredits(accountId: string, input: ReserveCreditsInput): Promise<ReserveCreditsResult>;

  /**
   * Settle a held reservation as spent: the hold leaves the reserved pool and
   * the `spend` entry is appended. Idempotent: capturing an already-captured
   * reservation answers the original entry.
   */
  captureReservation(accountId: string, reservationId: string): Promise<CaptureReservationResult>;

  /**
   * Return a held reservation's credits to the balance. Idempotent: releasing
   * an already-released reservation answers `repeated`.
   */
  releaseReservation(accountId: string, reservationId: string): Promise<ReleaseReservationResult>;

  /** One reservation of this account, or `null`. */
  getReservation(accountId: string, reservationId: string): Promise<BillingReservation | null>;

  /** The account's reservations, newest first. */
  listReservations(
    accountId: string,
    options?: ListBillingReservationsOptions,
  ): Promise<BillingReservation[]>;

  /** The account's ledger, newest first; append-only, so it never changes. */
  listLedgerEntries(
    accountId: string,
    options?: ListBillingLedgerOptions,
  ): Promise<BillingLedgerEntry[]>;
}
