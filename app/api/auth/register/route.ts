import {
  DuplicateAccountEmailError,
  InvalidAccountInputError,
  registerAccount,
} from '@/lib/server/account-auth/service';
import {
  accountAuthDisabledResponse,
  accountAuthError,
  accountAuthIsEnabled,
  accountAuthMutationGuard,
  accountAuthSessionResponse,
} from '@/lib/server/account-auth/http';

export const runtime = 'nodejs';

function readJsonBody(body: unknown): {
  email: unknown;
  displayName?: unknown;
  password: unknown;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { email: undefined, password: undefined };
  }
  return body as { email: unknown; displayName?: unknown; password: unknown };
}

export async function POST(request: Request): Promise<Response> {
  if (!accountAuthIsEnabled()) return accountAuthDisabledResponse();
  const mutationGuard = accountAuthMutationGuard(request);
  if (mutationGuard) return mutationGuard;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return accountAuthError('INVALID_REQUEST', 'Invalid JSON body', 400);
  }

  try {
    const result = await registerAccount(readJsonBody(body), request);
    return accountAuthSessionResponse(result.account, result.session, 201);
  } catch (error) {
    if (error instanceof InvalidAccountInputError) {
      return accountAuthError('INVALID_ACCOUNT_INPUT', error.message, 400);
    }
    if (error instanceof DuplicateAccountEmailError) {
      return accountAuthError(
        'ACCOUNT_EMAIL_UNAVAILABLE',
        'An account with this email already exists',
        409,
      );
    }
    console.error('[account-auth] registration failed', error);
    return accountAuthError('INTERNAL_ERROR', 'Unable to create the account', 500);
  }
}
