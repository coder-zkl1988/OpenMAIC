/**
 * GET /api/billing — the signed-in account's billing page data: the current
 * plan, wallet balances, plan/pack cards with their server-priced quotes,
 * recent orders. The buyer's own data only; the account is the request's
 * authenticated principal.
 */
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { isAccountAuthEnabled } from '@/lib/server/account-auth/config';
import {
  PACKS,
  PACK_IDS,
  PLANS,
  PLAN_IDS,
  PRICES,
  planPrice,
  money,
} from '@/lib/server/billing/products';
import { billingPersistence, listOrders, readSubscription } from '@/lib/server/billing/orders';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

export const runtime = 'nodejs';

function withNoStore(headers: Headers): Headers {
  const merged = new Headers(headers);
  merged.set('cache-control', 'private, no-store');
  return merged;
}

function refusal(
  status: number,
  code: string,
  message: string,
  responseHeaders: Headers,
): Response {
  return NextResponse.json(
    { error: { code, message } },
    { status, headers: withNoStore(responseHeaders) },
  );
}

function accountOf(principal: { kind: string; ownerId: string }): string | null {
  return /^acct:[0-9a-f-]{36}$/i.test(principal.ownerId) ? principal.ownerId.toLowerCase() : null;
}

export async function GET(req: NextRequest): Promise<Response> {
  if (!isAccountAuthEnabled()) {
    return refusal(
      404,
      'ACCOUNT_AUTH_DISABLED',
      'Account authentication is disabled',
      new Headers(),
    );
  }
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  return withRequestOwner(req, async (principal, responseHeaders) => {
    const accountId = accountOf(principal);
    if (!accountId) {
      return refusal(
        401,
        'ACCOUNT_REQUIRED',
        'billing is for a signed-in account',
        responseHeaders,
      );
    }
    const { withTransaction } = await billingPersistence();
    const now = Date.now();
    const data = await withTransaction(async (tx) => {
      const sub = await readSubscription(tx, accountId);
      const orders = await listOrders(tx, accountId);
      const wallet = await tx.query<{ balance: string | number; reserved: string | number }>(
        'SELECT balance, reserved FROM billing_wallets WHERE account_id = $1',
        [accountId],
      );
      const quotes = Object.fromEntries(
        PLAN_IDS.filter((plan): plan is keyof typeof PRICES => plan in PRICES).map((plan) => [
          plan,
          Object.fromEntries(
            (['m', 'y'] as const)
              .filter((cycle) => PRICES[plan][cycle] != null)
              .map((cycle) => {
                const price = planPrice(sub, plan, cycle, now);
                return [
                  cycle,
                  {
                    amount: price.amount,
                    list: price.list,
                    credited: price.credited,
                    upgrade: price.upgrade,
                    priceLabel: money(price.amount),
                  },
                ];
              }),
          ),
        ]),
      );
      return {
        subscription: {
          plan: sub.plan,
          planName: PLANS[sub.plan].name,
          cycle: sub.cycle,
          startedAt: sub.startedAt ? new Date(sub.startedAt).toISOString() : null,
          expiresAt: sub.expiresAt ? new Date(sub.expiresAt).toISOString() : null,
        },
        credits: {
          available: wallet.rows[0] ? Number(wallet.rows[0].balance) : 0,
          reserved: wallet.rows[0] ? Number(wallet.rows[0].reserved) : 0,
        },
        plans: PLAN_IDS.map((id) => ({
          id,
          name: PLANS[id].name,
          credits: PLANS[id].credits,
          feats: PLANS[id].feats,
          prices: id === 'free' ? { m: 0, y: null } : PRICES[id],
          current: sub.plan === id,
        })),
        packs: PACK_IDS.map((id) => ({
          id,
          name: PACKS[id].name,
          credits: PACKS[id].credits,
          price: PACKS[id].price,
          priceLabel: money(PACKS[id].price),
        })),
        quotes,
        orders,
      };
    });
    return NextResponse.json(data, { headers: withNoStore(responseHeaders) });
  });
}
