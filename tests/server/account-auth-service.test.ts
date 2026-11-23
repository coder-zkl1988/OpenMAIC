import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAccountAuthPersistence: vi.fn(),
  hashPassword: vi.fn(async () => 'scrypt$32768$8$1$c2FsdDEyMzQ1Njc4$' + 'a'.repeat(88)),
  verifyPassword: vi.fn(),
}));

vi.mock('@/lib/server/account-auth/session', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/account-auth/session')>();
  return { ...original, getAccountAuthPersistence: mocks.getAccountAuthPersistence };
});
vi.mock('@/lib/server/account-auth/password', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/account-auth/password')>();
  return { ...original, hashPassword: mocks.hashPassword, verifyPassword: mocks.verifyPassword };
});

import {
  DuplicateAccountEmailError,
  InvalidAccountCredentialsError,
  InvalidAccountInputError,
  loginAccount,
  normalizeAccountEmail,
  readDisplayName,
  registerAccount,
} from '@/lib/server/account-auth/service';

const account = {
  id: 'acct:123e4567-e89b-42d3-a456-426614174000',
  email: 'user@example.com',
  display_name: 'User',
  email_verified_at: null,
  disabled_at: null,
};

function queryResult<T extends Record<string, unknown>>(rows: T[]) {
  return { rows };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('account service input handling', () => {
  it('normalizes email case and rejects malformed addresses', () => {
    expect(normalizeAccountEmail(' User@Example.COM ')).toBe('user@example.com');
    expect(() => normalizeAccountEmail('not-an-email')).toThrow(InvalidAccountInputError);
    expect(() => normalizeAccountEmail('a\u0000@b.com')).toThrow(InvalidAccountInputError);
  });

  it('derives a safe display name from email and rejects controls', () => {
    expect(readDisplayName(undefined, 'learner@example.com')).toBe('learner');
    // The shipped registration form always sends the field, so a blank one
    // must fall back like an omitted one.
    expect(readDisplayName('', 'learner@example.com')).toBe('learner');
    expect(readDisplayName('   ', 'learner@example.com')).toBe('learner');
    expect(() => readDisplayName('bad\nname', 'learner@example.com')).toThrow(
      InvalidAccountInputError,
    );
  });
});

describe('account service persistence', () => {
  it('creates the account and session in one transaction', async () => {
    const txQuery = vi
      .fn()
      .mockResolvedValueOnce(queryResult([account]))
      .mockResolvedValueOnce({ rows: [] });
    const withTransaction = vi.fn(async (body: (queryable: { query: typeof txQuery }) => unknown) =>
      body({ query: txQuery }),
    );
    mocks.getAccountAuthPersistence.mockResolvedValue({
      queryable: { query: vi.fn() },
      withTransaction,
    });

    const result = await registerAccount({
      email: 'User@Example.com',
      password: 'long enough password',
    });

    expect(result.account).toEqual(account);
    expect(withTransaction).toHaveBeenCalledOnce();
    expect(txQuery).toHaveBeenCalledTimes(2);
    expect(txQuery.mock.calls[0]?.[0]).toContain('INSERT INTO accounts');
    expect(txQuery.mock.calls[1]?.[0]).toContain('INSERT INTO account_sessions');
  });

  it('registers with a blank display name under the email-derived default', async () => {
    const txQuery = vi
      .fn()
      .mockResolvedValueOnce(queryResult([account]))
      .mockResolvedValueOnce({ rows: [] });
    const withTransaction = vi.fn(async (body: (queryable: { query: typeof txQuery }) => unknown) =>
      body({ query: txQuery }),
    );
    mocks.getAccountAuthPersistence.mockResolvedValue({
      queryable: { query: vi.fn() },
      withTransaction,
    });

    await registerAccount({
      email: 'User@Example.com',
      displayName: '',
      password: 'long enough password',
    });

    // The default derives from the normalized email.
    const insert = txQuery.mock.calls[0]?.[1] as unknown[];
    expect(insert[3]).toBe('user');
  });

  it('maps a duplicate email constraint to a public domain error', async () => {
    const withTransaction = vi.fn().mockRejectedValue({ code: '23505' });
    mocks.getAccountAuthPersistence.mockResolvedValue({
      queryable: { query: vi.fn() },
      withTransaction,
    });

    await expect(
      registerAccount({ email: 'user@example.com', password: 'long enough password' }),
    ).rejects.toBeInstanceOf(DuplicateAccountEmailError);
  });

  it('rejects a wrong password and does not create a session', async () => {
    const query = vi.fn().mockResolvedValue(queryResult([{ ...account, password_hash: 'hash' }]));
    const withTransaction = vi.fn();
    mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query }, withTransaction });
    mocks.verifyPassword.mockResolvedValue(false);

    await expect(
      loginAccount({ email: 'USER@example.com', password: 'wrong password' }),
    ).rejects.toBeInstanceOf(InvalidAccountCredentialsError);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('rejects disabled accounts even when the password matches', async () => {
    const query = vi
      .fn()
      .mockResolvedValue(
        queryResult([{ ...account, disabled_at: new Date(), password_hash: 'hash' }]),
      );
    const withTransaction = vi.fn();
    mocks.getAccountAuthPersistence.mockResolvedValue({ queryable: { query }, withTransaction });
    mocks.verifyPassword.mockResolvedValue(true);

    await expect(
      loginAccount({ email: 'user@example.com', password: 'correct password' }),
    ).rejects.toBeInstanceOf(InvalidAccountCredentialsError);
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
