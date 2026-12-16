import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
export const PASSWORD_HASH_ALGORITHM = 'scrypt';
export const PASSWORD_SCRYPT_N = 32_768;
export const PASSWORD_SCRYPT_R = 8;
export const PASSWORD_SCRYPT_P = 1;
export const PASSWORD_KEY_LENGTH = 64;
export const PASSWORD_SALT_LENGTH = 16;
export const PASSWORD_MAX_LENGTH = 1024;

const PASSWORD_MAX_MEMORY = 64 * 1024 * 1024;
const PASSWORD_FORMAT = /^(scrypt)\$(\d+)\$(\d+)\$(\d+)\$([^$]+)\$([^$]+)$/;
const DUMMY_PASSWORD = randomBytes(32).toString('hex');
const DUMMY_SALT = randomBytes(PASSWORD_SALT_LENGTH);

function assertPasswordInput(password: string): void {
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw new Error('password must be between 1 and 1024 characters');
  }
}

function maxMemory(n: number, r: number, p: number): number {
  return Math.max(PASSWORD_MAX_MEMORY, 128 * n * r * Math.max(1, p) * 2);
}

async function derivePassword(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  keyLength: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      keyLength,
      { N: n, r, p, maxmem: maxMemory(n, r, p) },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey as Buffer);
      },
    );
  });
}

async function performDummyVerification(): Promise<void> {
  await derivePassword(
    DUMMY_PASSWORD,
    DUMMY_SALT,
    PASSWORD_SCRYPT_N,
    PASSWORD_SCRYPT_R,
    PASSWORD_SCRYPT_P,
    PASSWORD_KEY_LENGTH,
  );
}

/** Hash a password with an independent random salt. */
export async function hashPassword(password: string): Promise<string> {
  assertPasswordInput(password);
  const salt = randomBytes(PASSWORD_SALT_LENGTH);
  const hash = await derivePassword(
    password,
    salt,
    PASSWORD_SCRYPT_N,
    PASSWORD_SCRYPT_R,
    PASSWORD_SCRYPT_P,
    PASSWORD_KEY_LENGTH,
  );
  return [
    PASSWORD_HASH_ALGORITHM,
    PASSWORD_SCRYPT_N,
    PASSWORD_SCRYPT_R,
    PASSWORD_SCRYPT_P,
    salt.toString('base64'),
    hash.toString('base64'),
  ].join('$');
}

/**
 * Verify a stored password hash without making malformed or missing accounts
 * cheaper to probe than existing accounts.
 */
export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    await performDummyVerification();
    return false;
  }

  const match = typeof stored === 'string' ? PASSWORD_FORMAT.exec(stored) : null;
  if (!match) {
    await performDummyVerification();
    return false;
  }

  const [, algorithm, nText, rText, pText, saltText, hashText] = match;
  const n = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(saltText!, 'base64');
    expected = Buffer.from(hashText!, 'base64');
  } catch {
    await performDummyVerification();
    return false;
  }

  // Bound parameters before spending memory on a database-controlled value.
  if (
    algorithm !== PASSWORD_HASH_ALGORITHM ||
    !Number.isSafeInteger(n) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    n < 16_384 ||
    n > 1_048_576 ||
    (n & (n - 1)) !== 0 ||
    r < 1 ||
    r > 8 ||
    p < 1 ||
    p > 8 ||
    128 * n * r > PASSWORD_MAX_MEMORY ||
    salt.length < 8 ||
    salt.length > 64 ||
    expected.length < 16 ||
    expected.length > 256
  ) {
    await performDummyVerification();
    return false;
  }

  const actual = await derivePassword(password, salt, n, r, p, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Validate the public password field before hashing it. */
export function validatePassword(password: unknown): password is string {
  return (
    typeof password === 'string' && password.length >= 8 && password.length <= PASSWORD_MAX_LENGTH
  );
}
