/**
 * The public account-entitlement contract (`GET /api/account/entitlement`).
 *
 * The DTO is explicit: every field is named here, and the route serializes
 * exactly this shape — no spread of a wallet row, no configuration view, no
 * principal. It is secret-free by construction: nothing in it can carry a
 * provider id, an endpoint, a credential or an owner id, because no field
 * holds one. Fields are added by widening these interfaces (and bumping
 * {@link ENTITLEMENT_REVISION} when the shape changes), never by passing
 * richer objects through.
 */
import type { PublicModelCatalog } from './public-catalog';

export const ENTITLEMENT_SCHEMA = 'openmaic.account-entitlement/v1';

/** The DTO's own contract revision, not a wallet's or an account's. */
export const ENTITLEMENT_REVISION = 1;

/**
 * The account states the read reports, from the account-auth lifecycle
 * (`lib/server/account-auth`, `disabled_at`). A disabled account's session
 * never authenticates, so a request that reaches the read always names an
 * enabled account; the field stays in the contract so a future state that
 * suspends without revoking live sessions does not change the DTO's shape.
 */
export type AccountStatus = 'active' | 'disabled';

export interface AccountEntitlementAccount {
  readonly status: AccountStatus;
}

/** Credit units as whole numbers (`@openmaic/storage/billing`); no wallet row reads as zeros. */
export interface AccountEntitlementCredits {
  readonly available: number;
  readonly reserved: number;
}

export interface AccountEntitlement {
  readonly schema: typeof ENTITLEMENT_SCHEMA;
  readonly revision: number;
  readonly account: AccountEntitlementAccount;
  readonly credits: AccountEntitlementCredits;
  readonly models: PublicModelCatalog;
}
