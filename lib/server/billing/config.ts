/**
 * Server-only configuration of app-level generation billing
 * (`lib/server/billing`). Off by default: a deployment turns it on by naming
 * a fixed credit price for a generation run, and until then nothing about a
 * start, a completion or a discard changes.
 */

/**
 * How long a run's unused hold waits for a reaper before it should be
 * released, unless `OPENMAIC_BILLING_RESERVATION_TTL_HOURS` says otherwise.
 */
export const DEFAULT_BILLING_RESERVATION_TTL_HOURS = 24 * 7;

function positiveIntegerFromEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export interface GenerationBillingConfig {
  /**
   * Whether starts reserve fixed credits. On exactly when
   * `OPENMAIC_BILLING_CREDITS_PER_RUN` names a positive integer; an invalid
   * value throws rather than falling back to off, so a misconfigured price
   * never quietly disables billing.
   */
  readonly enabled: boolean;
  /** The credit units every generation run is charged; `0` while disabled. */
  readonly creditsPerRun: number;
  /** The `expiresAt` a reservation is recorded with for the run reaper. */
  readonly reservationTtlMs: number;
}

/** Read on every call, so a test (or an operator restart) sees the environment as it is. */
export function generationBillingConfig(): GenerationBillingConfig {
  const creditsPerRun = positiveIntegerFromEnv('OPENMAIC_BILLING_CREDITS_PER_RUN');
  const ttlHours = positiveIntegerFromEnv('OPENMAIC_BILLING_RESERVATION_TTL_HOURS');
  const reservationTtlMs = (ttlHours ?? DEFAULT_BILLING_RESERVATION_TTL_HOURS) * 60 * 60 * 1000;
  return creditsPerRun === undefined
    ? { enabled: false, creditsPerRun: 0, reservationTtlMs }
    : { enabled: true, creditsPerRun, reservationTtlMs };
}
