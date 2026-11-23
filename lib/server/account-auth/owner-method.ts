import {
  OWNER_ROLES,
  type OwnerAuthMethod,
  type OwnerAuthMethodResult,
} from '@/lib/server/identity';
import { cookies } from 'next/headers';

import {
  ACCOUNT_SESSION_COOKIE,
  accountSessionCookieHeader,
  accountSessionCookieOptions,
  authenticateAccountSession,
  clearAccountSessionCookieHeader,
  getAccountAuthPersistence,
  isAccountOwnerId,
  isAccountSessionToken,
  readAccountSessionToken,
  type AuthenticatedAccount,
} from './session';

const ACCOUNT_ROLES: ReadonlySet<string> = new Set([OWNER_ROLES.coursePublish]);

function principalFor(account: AuthenticatedAccount) {
  return {
    ownerId: account.id,
    kind: 'user' as const,
    roles: ACCOUNT_ROLES,
    assurance: 'verified' as const,
    channel: 'web',
  };
}

async function authenticateToken(
  token: string | undefined,
  renew: (cookie: string) => void,
): Promise<OwnerAuthMethodResult> {
  if (token === undefined) return { status: 'not-applicable' };
  if (!isAccountSessionToken(token)) {
    return { status: 'invalid', reason: 'session token is malformed' };
  }
  const { queryable } = await getAccountAuthPersistence();
  const account = await authenticateAccountSession(queryable, token);
  if (!account)
    return { status: 'invalid', reason: 'session is unknown, expired, revoked, or disabled' };
  if (account.renewed) renew(accountSessionCookieHeader(token));
  return { status: 'authenticated', principal: principalFor(account) };
}

/** Database-backed application session authentication for the owner seam. */
export const accountSessionAuthMethod: OwnerAuthMethod = {
  name: 'accountSession',

  async authenticate(req) {
    const cookiesToSet: string[] = [];
    const result = await authenticateToken(readAccountSessionToken(req.headers), (cookie) => {
      cookiesToSet.push(cookie);
    });
    if (result.status === 'invalid') {
      return { ...result, clearCookies: [clearAccountSessionCookieHeader()] };
    }
    return cookiesToSet.length ? { ...result, setCookies: cookiesToSet } : result;
  },

  async authenticateFromContext() {
    const cookieStore = await cookies();
    const token = cookieStore.get(ACCOUNT_SESSION_COOKIE)?.value;
    const result = await authenticateToken(token, (cookie) => {
      const separator = cookie.indexOf('=');
      const valueEnd = cookie.indexOf(';', separator);
      const value = cookie.slice(separator + 1, valueEnd < 0 ? cookie.length : valueEnd);
      let decodedValue = value;
      try {
        decodedValue = decodeURIComponent(value);
      } catch {
        // The token was already validated before renewal, so leave an opaque
        // value untouched if a future cookie serializer changes its encoding.
      }
      cookieStore.set(ACCOUNT_SESSION_COOKIE, decodedValue, accountSessionCookieOptions());
    });
    if (result.status === 'invalid') {
      try {
        cookieStore.set(ACCOUNT_SESSION_COOKIE, '', {
          ...accountSessionCookieOptions(),
          maxAge: 0,
        });
      } catch {
        // The action may run outside a writable cookie context. The refusal
        // still prevents the request from being treated as another owner.
      }
    }
    return result;
  },

  describeStoredOwner(ownerId) {
    return isAccountOwnerId(ownerId) ? { kind: 'user', roles: ACCOUNT_ROLES } : undefined;
  },
};
