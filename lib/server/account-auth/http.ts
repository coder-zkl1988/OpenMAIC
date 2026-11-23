import { NextResponse } from 'next/server';

import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';

import {
  accountSessionCookieHeader,
  clearAccountSessionCookieHeader,
  type AccountRecord,
  type CreatedAccountSession,
} from './session';
import { isAccountAuthEnabled } from './config';
import { toAccountPublicDto } from './service';

export const ACCOUNT_AUTH_CACHE_CONTROL = 'private, no-store';

export function accountAuthHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set('Cache-Control', ACCOUNT_AUTH_CACHE_CONTROL);
  return headers;
}

export function accountAuthJson<T extends Record<string, unknown>>(
  data: T,
  status = 200,
  extra?: HeadersInit,
): NextResponse {
  return NextResponse.json(
    { success: true, ...data },
    {
      status,
      headers: accountAuthHeaders(extra),
    },
  );
}

export function accountAuthError(
  code: string,
  message: string,
  status: number,
  extra?: HeadersInit,
): NextResponse {
  return NextResponse.json(
    { success: false, errorCode: code, error: message },
    { status, headers: accountAuthHeaders(extra) },
  );
}

export function accountAuthSessionResponse(
  account: AccountRecord,
  session: CreatedAccountSession,
  status = 200,
): NextResponse {
  return accountAuthJson({ account: toAccountPublicDto(account) }, status, {
    'Set-Cookie': accountSessionCookieHeader(session.token),
  });
}

export function accountAuthLogoutResponse(status = 200): NextResponse {
  return accountAuthJson({ loggedOut: true }, status, {
    'Set-Cookie': clearAccountSessionCookieHeader(),
  });
}

export function accountAuthPublicDto(account: AccountRecord) {
  return toAccountPublicDto(account);
}

export function accountAuthDisabledResponse(): NextResponse {
  return accountAuthError('ACCOUNT_AUTH_DISABLED', 'Account authentication is disabled', 404);
}

export function accountAuthIsEnabled(): boolean {
  return isAccountAuthEnabled();
}

export function accountAuthMutationGuard(request: Request): NextResponse | undefined {
  if (!isSameOriginJsonRequest(request)) {
    return accountAuthError(
      'CROSS_ORIGIN_REFUSED',
      'Account mutations must be same-origin JSON requests',
      403,
    );
  }
  return undefined;
}
