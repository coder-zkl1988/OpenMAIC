import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registerAccount: vi.fn(),
  loginAccount: vi.fn(),
  getAccountAuthPersistence: vi.fn(),
  readAccountSessionToken: vi.fn(),
  revokeAccountSession: vi.fn(),
  authenticateAccountSession: vi.fn(),
}));

vi.mock('@/lib/server/account-auth/service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/account-auth/service')>();
  return {
    ...original,
    registerAccount: mocks.registerAccount,
    loginAccount: mocks.loginAccount,
  };
});

vi.mock('@/lib/server/account-auth/session', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/account-auth/session')>();
  return {
    ...original,
    getAccountAuthPersistence: mocks.getAccountAuthPersistence,
    readAccountSessionToken: mocks.readAccountSessionToken,
    revokeAccountSession: mocks.revokeAccountSession,
    authenticateAccountSession: mocks.authenticateAccountSession,
  };
});

import { POST as register } from '@/app/api/auth/register/route';
import { POST as login } from '@/app/api/auth/login/route';
import { POST as logout } from '@/app/api/auth/logout/route';
import { GET as me } from '@/app/api/auth/me/route';
import {
  DuplicateAccountEmailError,
  InvalidAccountCredentialsError,
} from '@/lib/server/account-auth/service';
import { ACCOUNT_SESSION_MAX_AGE_SECONDS } from '@/lib/server/account-auth/session';

const account = {
  id: 'acct:123e4567-e89b-42d3-a456-426614174000',
  email: 'user@example.com',
  display_name: 'User',
  email_verified_at: null,
  disabled_at: null,
};

const session = {
  sessionId: 'sess:123e4567-e89b-42d3-a456-426614174000',
  token: 'a'.repeat(43),
  expiresAt: new Date('2026-11-30T00:00:00.000Z'),
};

function jsonRequest(path: string, body: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

function validJsonRequest(path: string, body: Record<string, unknown>): Request {
  return jsonRequest(path, JSON.stringify(body));
}

beforeEach(() => {
  vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
  vi.clearAllMocks();
  mocks.registerAccount.mockResolvedValue({ account, session });
  mocks.loginAccount.mockResolvedValue({ account, session });
  mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query: vi.fn() } });
  mocks.readAccountSessionToken.mockReturnValue(undefined);
  mocks.revokeAccountSession.mockResolvedValue(true);
  mocks.authenticateAccountSession.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('account authentication routes', () => {
  it('registers an account, sets the session cookie, and disables caching', async () => {
    const response = await register(
      validJsonRequest('/api/auth/register', {
        email: 'user@example.com',
        displayName: 'User',
        password: 'long enough password',
      }),
    );

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toContain('openmaic_session=');
    await expect(response.json()).resolves.toEqual({
      success: true,
      account: {
        id: account.id,
        email: account.email,
        displayName: account.display_name,
        emailVerified: false,
      },
    });
    expect(mocks.registerAccount).toHaveBeenCalledWith(
      {
        email: 'user@example.com',
        displayName: 'User',
        password: 'long enough password',
      },
      expect.any(Request),
    );
  });

  it('returns a conflict for a duplicate registration email', async () => {
    mocks.registerAccount.mockRejectedValueOnce(new DuplicateAccountEmailError());

    const response = await register(
      validJsonRequest('/api/auth/register', {
        email: 'user@example.com',
        password: 'long enough password',
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errorCode: 'ACCOUNT_EMAIL_UNAVAILABLE',
    });
  });

  it('rejects invalid JSON before calling the registration service', async () => {
    const response = await register(jsonRequest('/api/auth/register', '{'));

    expect(response.status).toBe(400);
    expect(mocks.registerAccount).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errorCode: 'INVALID_REQUEST',
    });
  });

  it('rejects cross-origin account mutations before reading the body', async () => {
    const request = jsonRequest('/api/auth/login', '{not-json}', {
      'sec-fetch-site': 'cross-site',
    });

    const response = await login(request);

    expect(response.status).toBe(403);
    expect(mocks.loginAccount).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errorCode: 'CROSS_ORIGIN_REFUSED',
    });
  });

  it('logs in with the same session response contract', async () => {
    const response = await login(
      validJsonRequest('/api/auth/login', {
        email: 'user@example.com',
        password: 'long enough password',
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toContain('openmaic_session=');
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      account: { id: account.id, email: account.email },
    });
  });

  it('maps invalid login credentials to a non-enumerating 401 response', async () => {
    mocks.loginAccount.mockRejectedValueOnce(new InvalidAccountCredentialsError());

    const response = await login(
      validJsonRequest('/api/auth/login', {
        email: 'user@example.com',
        password: 'wrong password',
      }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      error: 'Invalid email or password',
    });
  });

  it('returns 404 for every route when account authentication is disabled', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'false');

    const registerResponse = await register(
      validJsonRequest('/api/auth/register', { email: 'a@example.com', password: 'password' }),
    );
    const loginResponse = await login(
      validJsonRequest('/api/auth/login', { email: 'a@example.com', password: 'password' }),
    );
    const logoutResponse = await logout(jsonRequest('/api/auth/logout', '{}'));
    const meResponse = await me(new Request('http://localhost/api/auth/me'));

    expect(
      [registerResponse, loginResponse, logoutResponse, meResponse].map((item) => item.status),
    ).toEqual([404, 404, 404, 404]);
    expect(mocks.registerAccount).not.toHaveBeenCalled();
    expect(mocks.loginAccount).not.toHaveBeenCalled();
  });
});

describe('logout and current-account routes', () => {
  it('revokes the presented session and clears the browser cookie', async () => {
    const token = 'b'.repeat(43);
    mocks.readAccountSessionToken.mockReturnValueOnce(token);

    const response = await logout(jsonRequest('/api/auth/logout', '{}'));

    expect(response.status).toBe(200);
    expect(mocks.getAccountAuthPersistence).toHaveBeenCalledOnce();
    expect(mocks.revokeAccountSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.any(Function) }),
      token,
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toContain('openmaic_session=;');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    await expect(response.json()).resolves.toEqual({ success: true, loggedOut: true });
  });

  it('clears the cookie even when no account session is presented', async () => {
    const response = await logout(jsonRequest('/api/auth/logout', '{}'));

    expect(response.status).toBe(200);
    expect(mocks.getAccountAuthPersistence).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('returns the authenticated account without exposing session fields', async () => {
    mocks.readAccountSessionToken.mockReturnValueOnce('c'.repeat(43));
    mocks.authenticateAccountSession.mockResolvedValueOnce({
      ...account,
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt,
      renewed: false,
    });

    const response = await me(
      new Request('http://localhost/api/auth/me', {
        headers: { cookie: `openmaic_session=${'c'.repeat(43)}` },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      success: true,
      account: {
        id: account.id,
        email: account.email,
        displayName: account.display_name,
        emailVerified: false,
      },
    });
  });

  it('propagates a renewal by resetting the session cookie on the response', async () => {
    const token = 'c'.repeat(43);
    mocks.readAccountSessionToken.mockReturnValueOnce(token);
    mocks.authenticateAccountSession.mockResolvedValueOnce({
      ...account,
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt,
      renewed: true,
    });

    const response = await me(
      new Request('http://localhost/api/auth/me', {
        headers: { cookie: `openmaic_session=${token}` },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toContain(`openmaic_session=${token}`);
    expect(setCookie).toContain(`Max-Age=${ACCOUNT_SESSION_MAX_AGE_SECONDS}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
  });

  it('returns 401 when the session is absent or unusable', async () => {
    const missing = await me(new Request('http://localhost/api/auth/me'));
    expect(missing.status).toBe(401);
    expect(mocks.getAccountAuthPersistence).not.toHaveBeenCalled();

    mocks.readAccountSessionToken.mockReturnValueOnce('d'.repeat(43));
    const unusable = await me(
      new Request('http://localhost/api/auth/me', {
        headers: { cookie: `openmaic_session=${'d'.repeat(43)}` },
      }),
    );
    expect(unusable.status).toBe(401);
    await expect(unusable.json()).resolves.toMatchObject({
      success: false,
      errorCode: 'UNAUTHENTICATED',
    });
    expect(unusable.headers.get('set-cookie')).toContain('openmaic_session=;');
    expect(unusable.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});
