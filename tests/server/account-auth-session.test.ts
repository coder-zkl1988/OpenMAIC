import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ACCOUNT_SESSION_COOKIE,
  ACCOUNT_SESSION_MAX_AGE_SECONDS,
  ACCOUNT_SESSION_RENEW_THRESHOLD_SECONDS,
  accountOwnerId,
  accountSessionCookieHeader,
  authenticateAccountSession,
  clearAccountSessionCookieHeader,
  createAccountSession,
  hashSessionToken,
  isAccountOwnerId,
  isAccountSessionToken,
  readAccountSessionToken,
  revokeAccountSession,
} from '@/lib/server/account-auth/session';

function queryResult<T extends Record<string, unknown>>(rows: T[]) {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('account session primitives', () => {
  it('validates opaque session tokens and account owner ids', () => {
    const token = 'a'.repeat(43);
    const ownerId = 'acct:123e4567-e89b-42d3-a456-426614174000';

    expect(isAccountSessionToken(token)).toBe(true);
    expect(isAccountSessionToken(`${token}x`)).toBe(false);
    expect(isAccountSessionToken('not a token')).toBe(false);
    expect(isAccountOwnerId(ownerId)).toBe(true);
    expect(isAccountOwnerId(ownerId.replace('42d3', '32d3'))).toBe(false);
    expect(isAccountOwnerId('user:123e4567-e89b-42d3-a456-426614174000')).toBe(false);
    expect(accountOwnerId(ownerId)).toBe(ownerId);
    expect(() => accountOwnerId('acct:not-an-uuid')).toThrow(/Invalid account owner id/);
  });

  it('reads the account cookie and emits hardened cookie headers', () => {
    const token = 'A'.repeat(43);
    const headers = new Headers({ cookie: `other=value; ${ACCOUNT_SESSION_COOKIE}=${token}` });
    expect(readAccountSessionToken(headers)).toBe(token);

    const setCookie = accountSessionCookieHeader(token);
    expect(setCookie).toContain(`${ACCOUNT_SESSION_COOKIE}=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${ACCOUNT_SESSION_MAX_AGE_SECONDS}`);
    expect(clearAccountSessionCookieHeader()).toContain('Max-Age=0');
  });

  it('stores only the session hash and returns a random opaque token', async () => {
    const query = vi.fn(async () => queryResult([]));
    const session = await createAccountSession(
      { query } as never,
      'acct:123e4567-e89b-42d3-a456-426614174000',
    );

    expect(isAccountSessionToken(session.token)).toBe(true);
    expect(session.token).not.toBe(hashSessionToken(session.token));
    expect(query).toHaveBeenCalledOnce();
    const call = query.mock.calls[0] as unknown[];
    const params = call[1] as unknown[];
    expect(params[1]).toBe('acct:123e4567-e89b-42d3-a456-426614174000');
    expect(params[2]).toBe(hashSessionToken(session.token));
    expect(params[2]).not.toBe(session.token);
  });

  it('revokes only valid, live tokens', async () => {
    const query = vi.fn(async (..._args: unknown[]) => queryResult<Record<string, unknown>>([]));
    await expect(revokeAccountSession({ query } as never, 'malformed')).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValueOnce(queryResult([{ id: 'sess:1' }]));
    await expect(revokeAccountSession({ query } as never, 'a'.repeat(43))).resolves.toBe(true);
    expect(query).toHaveBeenCalledOnce();

    query.mockResolvedValueOnce(queryResult([]));
    await expect(revokeAccountSession({ query } as never, 'b'.repeat(43))).resolves.toBe(false);
  });
});

describe('authenticateAccountSession', () => {
  const baseRow = {
    id: 'acct:123e4567-e89b-42d3-a456-426614174000',
    email: 'user@example.com',
    display_name: 'User',
    email_verified_at: null,
    disabled_at: null,
    session_id: 'sess:1',
    session_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  };

  it('rejects malformed tokens without touching the database', async () => {
    const query = vi.fn();
    await expect(authenticateAccountSession({ query } as never, 'bad')).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('returns null for an unknown or expired session', async () => {
    const query = vi.fn(async () => queryResult([]));
    await expect(
      authenticateAccountSession({ query } as never, 'a'.repeat(43)),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledOnce();
  });

  it('renews sessions inside the renewal window', async () => {
    const expiresAt = new Date(Date.now() + (ACCOUNT_SESSION_RENEW_THRESHOLD_SECONDS - 60) * 1000);
    const query = vi
      .fn()
      .mockResolvedValueOnce(queryResult([{ ...baseRow, session_expires_at: expiresAt }]))
      .mockResolvedValueOnce(queryResult([]));
    const result = await authenticateAccountSession({ query } as never, 'a'.repeat(43));

    expect(result).toMatchObject({
      id: baseRow.id,
      sessionId: baseRow.session_id,
      renewed: true,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not renew a session outside the renewal window', async () => {
    const query = vi.fn(async () => queryResult([baseRow]));
    const result = await authenticateAccountSession({ query } as never, 'a'.repeat(43));

    expect(result).toMatchObject({ id: baseRow.id, renewed: false });
    expect(query).toHaveBeenCalledOnce();
  });
});
