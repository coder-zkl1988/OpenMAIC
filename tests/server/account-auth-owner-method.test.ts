import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  getAccountAuthPersistence: vi.fn(),
  cookieSet: vi.fn(),
}));

vi.mock('@/lib/server/account-auth/session', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/account-auth/session')>();
  return { ...original, getAccountAuthPersistence: mocks.getAccountAuthPersistence };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: vi.fn(), set: mocks.cookieSet }),
}));

import { accountSessionAuthMethod } from '@/lib/server/account-auth/owner-method';

const ownerId = 'acct:123e4567-e89b-42d3-a456-426614174000';
const token = 'a'.repeat(43);

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: ownerId,
    email: 'user@example.com',
    display_name: 'User',
    email_verified_at: null,
    disabled_at: null,
    session_id: 'sess:1',
    session_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    ...overrides,
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('account session owner method', () => {
  it('does not apply when the account cookie is absent', async () => {
    mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query: mocks.query } });
    const result = await accountSessionAuthMethod.authenticate({ headers: new Headers() });

    expect(result).toEqual({ status: 'not-applicable' });
    expect(mocks.getAccountAuthPersistence).not.toHaveBeenCalled();
  });

  it('returns invalid for an unusable presented cookie instead of falling back', async () => {
    mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query: mocks.query } });
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const result = await accountSessionAuthMethod.authenticate({
      headers: new Headers({ cookie: `openmaic_session=${token}` }),
    });

    expect(result).toEqual({
      status: 'invalid',
      reason: 'session is unknown, expired, revoked, or disabled',
      clearCookies: [expect.stringMatching(/^openmaic_session=;/)],
    });
  });

  it('authenticates a valid cookie and forwards a renewal cookie', async () => {
    mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query: mocks.query } });
    mocks.query
      .mockResolvedValueOnce({ rows: [row({ session_expires_at: new Date(Date.now() + 60_000) })] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const result = await accountSessionAuthMethod.authenticate({
      headers: new Headers({ cookie: `openmaic_session=${token}` }),
    });

    expect(result.status).toBe('authenticated');
    if (result.status === 'authenticated') {
      expect(result.principal).toMatchObject({
        ownerId,
        kind: 'user',
        assurance: 'verified',
        channel: 'web',
      });
      expect(result.principal.roles).toContain('course:publish');
      expect(result.setCookies).toEqual([expect.stringContaining('openmaic_session=')]);
    }
  });

  it('describes only account owner ids and never clears the account session for owner retirement', () => {
    expect(accountSessionAuthMethod.describeStoredOwner?.(ownerId)).toMatchObject({ kind: 'user' });
    expect(accountSessionAuthMethod.describeStoredOwner?.('anon:123')).toBeUndefined();
    expect(accountSessionAuthMethod.issuesAnonymousOwners).not.toBe(true);
    expect(accountSessionAuthMethod.clearCredential).toBeUndefined();
  });
});
