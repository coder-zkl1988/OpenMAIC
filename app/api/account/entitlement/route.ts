/**
 * GET /api/account/entitlement — the authenticated account's entitlement
 * read: account status, credit balances and the public model/capability
 * manifest (`lib/server/entitlement`).
 *
 * The account is the request's owner, through the owner identity seam
 * (`withRequestOwner`) — the `acct:<uuid>` id the account session method
 * mints (`lib/server/account-auth/owner-method.ts`) — never a request
 * parameter: the route takes no accountId or ownerId input, and a caller that
 * sends one is served its own entitlement regardless. Any principal that
 * names no account is refused without data: the anonymous fallback, a shared
 * team owner, a single-user owner, and the request whose credential is
 * invalid (the seam answers that itself, 401 `INVALID_CREDENTIAL`). With
 * account authentication off the endpoint does not exist (404
 * `ACCOUNT_AUTH_DISABLED`, the account surfaces' convention).
 *
 * The body is exactly `AccountEntitlement` (`lib/server/entitlement/types.ts`):
 * schema and revision, account status, available and reserved credits, and a
 * conservative public catalog. Nothing about providers is serialized — no
 * provider or registry ids, no endpoints, no credentials, no
 * `ResolvedModelTarget` — and the response is `private, no-store`: it is
 * account-specific and balance-bearing, so neither a shared cache nor a
 * browser may keep it.
 */
import { isBillingAccountId } from '@openmaic/storage';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { isAccountAuthEnabled } from '@/lib/server/account-auth/config';
import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { readAccountEntitlement } from '@/lib/server/entitlement/service';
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
    if (principal.kind === 'anonymous' || !isBillingAccountId(principal.ownerId)) {
      return refusal(
        401,
        'ACCOUNT_REQUIRED',
        'the entitlement read is for a signed-in account',
        responseHeaders,
      );
    }
    const { pool, withTransaction } = await getServerPersistenceProvider(
      process.env.DATABASE_URL ?? '',
    );
    const entitlement = await readAccountEntitlement(pool, withTransaction, principal.ownerId);
    return NextResponse.json(entitlement, { headers: withNoStore(responseHeaders) });
  });
}
