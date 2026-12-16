import {
  accountAuthDisabledResponse,
  accountAuthError,
  accountAuthIsEnabled,
  accountAuthLogoutResponse,
  accountAuthMutationGuard,
} from '@/lib/server/account-auth/http';
import {
  getAccountAuthPersistence,
  readAccountSessionToken,
  revokeAccountSession,
} from '@/lib/server/account-auth/session';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  if (!accountAuthIsEnabled()) return accountAuthDisabledResponse();
  const mutationGuard = accountAuthMutationGuard(request);
  if (mutationGuard) return mutationGuard;

  const token = readAccountSessionToken(request.headers);
  if (token === undefined) return accountAuthLogoutResponse();

  try {
    const { queryable } = await getAccountAuthPersistence();
    await revokeAccountSession(queryable, token);
    return accountAuthLogoutResponse();
  } catch (error) {
    console.error('[account-auth] logout failed', error);
    return accountAuthError('INTERNAL_ERROR', 'Unable to sign out', 500);
  }
}
