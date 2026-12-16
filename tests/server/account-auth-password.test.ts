import { describe, expect, it } from 'vitest';

import {
  PASSWORD_HASH_ALGORITHM,
  PASSWORD_KEY_LENGTH,
  PASSWORD_MAX_LENGTH,
  hashPassword,
  validatePassword,
  verifyPassword,
} from '@/lib/server/account-auth/password';

describe('account password hashing', () => {
  it('creates independently salted scrypt hashes and verifies them', async () => {
    const password = 'correct horse battery staple';
    const first = await hashPassword(password);
    const second = await hashPassword(password);

    expect(first).not.toBe(second);
    expect(first.split('$')).toHaveLength(6);
    expect(first.startsWith(`${PASSWORD_HASH_ALGORITHM}$`)).toBe(true);
    await expect(verifyPassword(password, first)).resolves.toBe(true);
    await expect(verifyPassword('wrong password', first)).resolves.toBe(false);
    await expect(verifyPassword(password, second)).resolves.toBe(true);
  }, 30_000);

  it('rejects invalid passwords before hashing', async () => {
    expect(validatePassword('short')).toBe(false);
    expect(validatePassword('a'.repeat(PASSWORD_MAX_LENGTH + 1))).toBe(false);
    expect(validatePassword(null)).toBe(false);
    expect(validatePassword('valid-password')).toBe(true);

    await expect(hashPassword('')).rejects.toThrow(/between 1 and 1024/);
    await expect(hashPassword('a'.repeat(PASSWORD_MAX_LENGTH + 1))).rejects.toThrow(
      /between 1 and 1024/,
    );
  });

  it('does not accept malformed or unsupported stored hashes', async () => {
    const malformed = [
      undefined,
      null,
      '',
      'not-a-scrypt-hash',
      'argon2id$1$2$3$c2FsdA$' + 'a'.repeat(32),
      'scrypt$32768$8$1$not-base64$not-base64',
      'scrypt$32768$8$1$' + Buffer.from('salt').toString('base64') + '$' + 'a'.repeat(400),
      'scrypt$32767$8$1$' + Buffer.from('salt12345').toString('base64') + '$' + 'a'.repeat(32),
    ];

    for (const stored of malformed) {
      await expect(
        verifyPassword('some password', stored as string | null | undefined),
      ).resolves.toBe(false);
    }
  }, 30_000);

  it('uses a fixed-length derived key for a valid hash', async () => {
    const hash = await hashPassword('a password that is long enough');
    const encodedHash = hash.split('$').at(-1)!;
    expect(Buffer.from(encodedHash, 'base64')).toHaveLength(PASSWORD_KEY_LENGTH);
  }, 30_000);
});
