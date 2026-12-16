/**
 * POST /api/billing/checkout — create an order and a Pancake checkout
 * session for the signed-in account; GET ?trade=… — poll that order's
 * status. The account is always the request's authenticated principal; the
 * amount is always priced server-side (`lib/server/billing/orders.ts`).
 *
 * Online payment is opt-in: without the WAFFO_PANCAKE_* configuration the
 * checkout answers 503 `CHECKOUT_NOT_CONFIGURED` and nothing else changes.
 */
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { isAccountAuthEnabled } from '@/lib/server/account-auth/config';
import { readPurchaseIntent } from '@/lib/server/billing/products';
import { CheckoutConfigurationError } from '@/lib/server/billing/pancake';
import { billingPersistence, checkoutStatus, startCheckout } from '@/lib/server/billing/orders';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

export const runtime = 'nodejs';

const NO_STORE = 'private, no-store';

function withNoStore(headers: Headers): Headers {
  const merged = new Headers(headers);
  merged.set('cache-control', NO_STORE);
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
  const match = /^acct:([0-9a-f-]{36})$/i.exec(principal.ownerId);
  return match ? principal.ownerId.toLowerCase() : null;
}

export async function POST(req: NextRequest): Promise<Response> {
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
        'checkout is for a signed-in account',
        responseHeaders,
      );
    }
    let body: { plan?: unknown; cycle?: unknown; pack?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return refusal(400, 'INVALID_REQUEST', 'request body must be JSON', responseHeaders);
    }
    const intent = readPurchaseIntent(body ?? {});
    if (!intent) {
      return refusal(400, 'INVALID_REQUEST', 'unknown plan, cycle, or pack', responseHeaders);
    }
    const origin = new URL(req.url).origin;
    try {
      const { pool } = await billingPersistence();
      const checkout = await startCheckout(pool, accountId, intent, origin);
      return NextResponse.json(checkout, { headers: withNoStore(responseHeaders) });
    } catch (error) {
      if (error instanceof CheckoutConfigurationError) {
        return refusal(503, 'CHECKOUT_NOT_CONFIGURED', error.message, responseHeaders);
      }
      console.error('[billing/checkout] failed', accountId, error);
      return refusal(502, 'CHECKOUT_FAILED', '创建支付失败，请稍后重试', responseHeaders);
    }
  });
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
        'checkout is for a signed-in account',
        responseHeaders,
      );
    }
    const trade = new URL(req.url).searchParams.get('trade') ?? '';
    if (!trade) {
      return refusal(400, 'INVALID_REQUEST', 'trade is required', responseHeaders);
    }
    try {
      const { withTransaction } = await billingPersistence();
      const status = await withTransaction((tx) => checkoutStatus(tx, accountId, trade));
      if (!status) {
        return refusal(404, 'ORDER_NOT_FOUND', '没有这笔订单', responseHeaders);
      }
      return NextResponse.json(status, { headers: withNoStore(responseHeaders) });
    } catch (error) {
      // Answer pending, like the reference implementation: the browser polls again.
      console.error('[billing/checkout] status query failed', trade, error);
      return NextResponse.json({ status: 'pending' }, { headers: withNoStore(responseHeaders) });
    }
  });
}
