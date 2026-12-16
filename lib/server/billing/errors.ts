/**
 * The refusals app-level generation billing answers a start with. They are
 * caller-facing: `startRefusal` (`lib/server/generation/run/start`) maps each
 * reason to its response code and status, so a refused start is an answer, not
 * a fault. Everything else billing raises (a storage `BillingError` that is
 * not an insufficient balance) stays unmapped and fails the start as a 500.
 */

/** Why a start was refused for billing. */
export type GenerationBillingRefusalReason =
  /** The owner's account cannot cover the run's fixed price. Nothing was held. */
  | 'insufficient-credits'
  /**
   * The run's owner is not an account owner (`acct:<uuid>`): an anonymous
   * owner, or a deployment whose accounts do not mint billing ids. Billing is
   * enabled, so it has nobody to charge.
   */
  | 'account-required';

/** A start refused by generation billing; the message is caller-facing. */
export class GenerationBillingRefusedError extends Error {
  override readonly name = 'GenerationBillingRefusedError';

  constructor(
    readonly reason: GenerationBillingRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/** Whether `error` is a billing refusal (and which). */
export function generationBillingRefusal(error: unknown): GenerationBillingRefusalReason | null {
  return error instanceof GenerationBillingRefusedError ? error.reason : null;
}
