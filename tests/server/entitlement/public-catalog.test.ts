import { describe, expect, it } from 'vitest';

import { MODEL_SLOTS } from '@/lib/config/model-slots';

import {
  PUBLIC_CATALOG_REVISION,
  PUBLIC_CATALOG_SCHEMA,
  publicModelCatalog,
} from '@/lib/server/entitlement/public-catalog';

/** Keys no public manifest may carry, whatever a future entry type grows. */
const FORBIDDEN = ['providerId', 'registryId', 'baseUrl', 'apiKey', 'credentials', 'ownerId'];

describe('public model catalog', () => {
  it('names exactly the capability roots of the product, from the static slot taxonomy', () => {
    const expected = [
      ...new Set(MODEL_SLOTS.filter((slot) => slot.parent === null).map((slot) => slot.capability)),
    ].sort();
    const { capabilities } = publicModelCatalog();
    expect(capabilities.map((capability) => capability.id).sort()).toEqual(expected);
    // Sorted, so the manifest is stable across releases that only reorder slots.
    expect(capabilities.map((capability) => capability.id)).toEqual(
      [...capabilities.map((capability) => capability.id)].sort(),
    );
  });

  it('gives the free plan the basic models only, a paid plan the full catalog', () => {
    // The catalog is static product data, never resolved from deployment or
    // workspace configuration: entries carry an id and capabilities, and
    // nothing that names a provider, endpoint or credential.
    expect(publicModelCatalog('free').models.map((model) => model.id)).toEqual(['openmaic.basic']);
    const paid = publicModelCatalog('pro').models.map((model) => model.id);
    expect(paid).toContain('openmaic.basic');
    expect(paid).toContain('openmaic.standard');
    expect(paid).toContain('openmaic.voice');
    expect(publicModelCatalog('team').models).toEqual(publicModelCatalog('pro').models);
  });

  it('carries only the public shape, never a provider, endpoint or credential key', () => {
    const serialized = JSON.stringify(publicModelCatalog('pro'));
    expect(JSON.parse(serialized)).toEqual({
      schema: PUBLIC_CATALOG_SCHEMA,
      revision: PUBLIC_CATALOG_REVISION,
      capabilities: expect.any(Array),
      models: expect.any(Array),
    });
    for (const forbidden of FORBIDDEN) expect(serialized).not.toContain(forbidden);
  });

  it('answers the same manifest every call, without consulting configuration', () => {
    expect(publicModelCatalog('pro')).toEqual(publicModelCatalog('pro'));
    expect(publicModelCatalog('pro')).not.toBe(publicModelCatalog('pro'));
  });
});
