/**
 * The public model/capability manifest an entitlement read exposes.
 *
 * Deliberately conservative, and derived only from allowlisted product
 * metadata: the static capability taxonomy (`lib/config/model-slots.ts`,
 * pure data that already ships to the client). It never derives an entry
 * from a deployment's or workspace's model configuration — that names
 * provider ids, registry ids and endpoints, and the resolved target
 * (`ResolvedModelTarget` in `lib/server/model-config/resolve-slot.ts`) even
 * carries the credentials. None of it may become public, so the entitlement
 * read does not resolve slots or touch configuration at all.
 *
 * Extension point: `models` stays empty until a product-owned public catalog
 * exists — product model ids tagged with capabilities, written here as data,
 * never read back from provider configuration. Consumers must read an empty
 * list as "no public catalog", not as "no models".
 */
import { MODEL_SLOTS, type SlotCapability } from '@/lib/config/model-slots';
import type { PlanId } from '@/lib/server/billing/products';

export const PUBLIC_CATALOG_SCHEMA = 'openmaic.public-catalog/v1';

/** Bumped only when the manifest's own shape changes; entries are data, not shape. */
export const PUBLIC_CATALOG_REVISION = 1;

export interface PublicCapability {
  readonly id: SlotCapability;
}

/**
 * A model as the product may name it publicly. Deliberately narrower than a
 * `ResolvedModelTarget`: no provider or registry id, no endpoint, no key.
 */
export interface PublicModelSummary {
  readonly id: string;
  readonly capabilities: readonly SlotCapability[];
}

export interface PublicModelCatalog {
  readonly schema: typeof PUBLIC_CATALOG_SCHEMA;
  readonly revision: number;
  readonly capabilities: readonly PublicCapability[];
  readonly models: readonly PublicModelSummary[];
}

/** The capability roots of the static slot taxonomy: the product's own vocabulary. */
const CAPABILITIES: readonly PublicCapability[] = Object.freeze(
  [...new Set(MODEL_SLOTS.filter((slot) => slot.parent === null).map((slot) => slot.capability))]
    .sort()
    .map((id) => ({ id })),
);

const NO_PUBLIC_MODELS: readonly PublicModelSummary[] = Object.freeze([]);

/**
 * The product's publicly named models, tagged with the capabilities they
 * serve. Pure product data — never derived from a deployment's provider
 * configuration, which names endpoints and credentials. A paid plan's
 * catalog is the free plan's plus the premium entries; a caller reads an
 * empty list as "no public catalog", not as "no models".
 */
const FREE_MODELS: readonly PublicModelSummary[] = Object.freeze([
  { id: 'openmaic.basic', capabilities: ['chat', 'document'] },
]);

const PAID_MODELS: readonly PublicModelSummary[] = Object.freeze([
  ...FREE_MODELS,
  { id: 'openmaic.standard', capabilities: ['chat', 'document', 'image', 'webSearch'] },
  { id: 'openmaic.voice', capabilities: ['tts', 'asr'] },
]);

/** The manifest for a plan tier: same answer for the same plan, configuration never consulted. */
export function publicModelCatalog(plan: PlanId = 'free'): PublicModelCatalog {
  return {
    schema: PUBLIC_CATALOG_SCHEMA,
    revision: PUBLIC_CATALOG_REVISION,
    capabilities: CAPABILITIES,
    models: plan === 'free' ? FREE_MODELS : PAID_MODELS,
  };
}
