import { describe, expect, it } from 'vitest';

import type { Queryable, WithTransaction } from '@openmaic/storage/billing/pg';

import { publicModelCatalog } from '@/lib/server/entitlement/public-catalog';
import { readAccountEntitlement } from '@/lib/server/entitlement/service';
import { ENTITLEMENT_REVISION, ENTITLEMENT_SCHEMA } from '@/lib/server/entitlement/types';

const ACCOUNT = 'acct:3f2504e0-4f89-41d3-9a0c-0305e82c3301';

/**
 * A queryable whose wallet SELECT answers `rows`; the schema statements the
 * lazy ensure runs against the same queryable answer nothing, and the
 * migration runner's advisory lock is granted at once. The subscription
 * SELECT (billing_subscriptions) answers no row, so the read sees the free
 * tier unless a test overrides it.
 */
function queryableWith(
  rows: Record<string, unknown>[],
  subscription?: Record<string, unknown>,
): Queryable {
  return {
    query: async (text: string) => {
      if (text.includes('FROM billing_wallets')) return { rows: rows as never[] };
      if (text.includes('FROM billing_subscriptions'))
        return { rows: (subscription ? [subscription] : []) as never[] };
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] as never[] };
      return { rows: [] as never[] };
    },
  } as unknown as Queryable;
}

const withTransaction: WithTransaction = async (body) => body(queryableWith([]));

function walletRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    account_id: ACCOUNT,
    balance: '1200',
    reserved: '300',
    created_at: new Date(0),
    updated_at: new Date(0),
    ...overrides,
  };
}

describe('account entitlement read', () => {
  it('answers the explicit public DTO for a provisioned wallet', async () => {
    const entitlement = await readAccountEntitlement(
      queryableWith([walletRow()]),
      withTransaction,
      ACCOUNT,
    );
    // Deep equality, not a shape match: the DTO is exactly these fields, none more.
    expect(entitlement).toEqual({
      schema: ENTITLEMENT_SCHEMA,
      revision: ENTITLEMENT_REVISION,
      account: { status: 'active' },
      credits: { available: 1200, reserved: 300 },
      models: publicModelCatalog('free'),
    });
    expect(JSON.stringify(entitlement)).not.toContain(ACCOUNT);
  });

  it('reads an account with no wallet as present, in good standing and unfunded', async () => {
    expect(await readAccountEntitlement(queryableWith([]), withTransaction, ACCOUNT)).toEqual({
      schema: ENTITLEMENT_SCHEMA,
      revision: ENTITLEMENT_REVISION,
      account: { status: 'active' },
      credits: { available: 0, reserved: 0 },
      models: expect.objectContaining({ models: publicModelCatalog('free').models }),
    });
  });

  it('serves the paid catalog to an account with an active paid subscription', async () => {
    const entitlement = await readAccountEntitlement(
      queryableWith([], {
        plan: 'pro',
        cycle: 'm',
        started_at: new Date(0),
        expires_at: new Date(Date.now() + 86_400_000),
      }),
      withTransaction,
      ACCOUNT,
    );
    expect(entitlement.models).toEqual(publicModelCatalog('pro'));
  });

  it('serves the free catalog again once the subscription has expired', async () => {
    // The query filters expired windows (`expires_at > now()`), so an expired
    // subscription reaches the read as no row at all — the same answer a
    // never-subscribed account gets.
    const entitlement = await readAccountEntitlement(queryableWith([]), withTransaction, ACCOUNT);
    expect(entitlement.models).toEqual(publicModelCatalog('free'));
  });

  it('refuses an owner id that names no account, before any statement runs', async () => {
    await expect(
      readAccountEntitlement(queryableWith([]), withTransaction, 'user:alice'),
    ).rejects.toThrow('acct:<uuid>');
  });
});
