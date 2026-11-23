import {
  accountAuthDisabledResponse,
  accountAuthError,
  accountAuthIsEnabled,
  accountAuthJson,
  accountAuthPublicDto,
} from '@/lib/server/account-auth/http';
import {
  accountSessionCookieHeader,
  clearAccountSessionCookieHeader,
  getAccountAuthPersistence,
  readAccountSessionToken,
  authenticateAccountSession,
} from '@/lib/server/account-auth/session';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  if (!accountAuthIsEnabled()) return accountAuthDisabledResponse();

  const token = readAccountSessionToken(request.headers);
  if (token === undefined) {
    return accountAuthError('UNAUTHENTICATED', 'Sign in required', 401);
  }

  try {
    const { queryable } = await getAccountAuthPersistence();
    const account = await authenticateAccountSession(queryable, token);
    if (!account) {
      return accountAuthError('UNAUTHENTICATED', 'Sign in required', 401, {
        'Set-Cookie': clearAccountSessionCookieHeader(),
      });
    }
    // A session this call just extended must reach the browser as a fresh
    // cookie, the way the owner seam sends one (owner-method.ts): without it
    // the browser keeps the original Max-Age and logs out while the server
    // session is still live.
    return accountAuthJson(
      { account: accountAuthPublicDto(account) },
      200,
      account.renewed ? { 'Set-Cookie': accountSessionCookieHeader(token) } : undefined,
    );
  } catch (error) {
    console.error('[account-auth] current-account lookup failed', error);
    return accountAuthError('INTERNAL_ERROR', 'Unable to load the account', 500);
  }
}
