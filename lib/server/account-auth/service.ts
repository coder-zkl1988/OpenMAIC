import { randomUUID } from 'node:crypto';

import { hashPassword, validatePassword, verifyPassword } from './password';
import {
  createAccountSession,
  getAccountAuthPersistence,
  type AccountRecord,
  type CreatedAccountSession,
} from './session';

export class InvalidAccountCredentialsError extends Error {
  constructor() {
    super('invalid account credentials');
    this.name = 'InvalidAccountCredentialsError';
  }
}

export class DuplicateAccountEmailError extends Error {
  constructor() {
    super('an account with this email already exists');
    this.name = 'DuplicateAccountEmailError';
  }
}

export class InvalidAccountInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAccountInputError';
  }
}

export interface AccountPublicDto {
  id: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
}

export interface AccountSessionContext {
  userAgent?: string | null;
  ipAddress?: string | null;
}

export function normalizeAccountEmail(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidAccountInputError('email is required');
  const email = value.trim();
  if (
    email.length === 0 ||
    email.length > 320 ||
    /[\u0000-\u001f\u007f]/.test(email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new InvalidAccountInputError('email is invalid');
  }
  return email.toLowerCase();
}

function displayNameFromEmail(email: string): string {
  return email.split('@', 1)[0]!.slice(0, 100) || 'OpenMAIC user';
}

export function readDisplayName(value: unknown, email: string): string {
  if (value === undefined) return displayNameFromEmail(email);
  if (typeof value !== 'string') throw new InvalidAccountInputError('displayName is invalid');
  const name = value.trim();
  // A blank value is "none given", not a bad name: the shipped registration
  // form always sends the field, so an empty one must fall back to the same
  // default an omitted field gets.
  if (name.length === 0) return displayNameFromEmail(email);
  if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new InvalidAccountInputError('displayName is invalid');
  }
  return name;
}

export function readRegistrationPassword(value: unknown): string {
  if (!validatePassword(value)) {
    throw new InvalidAccountInputError('password must be between 8 and 1024 characters');
  }
  return value;
}

export function toAccountPublicDto(account: AccountRecord): AccountPublicDto {
  return {
    id: account.id,
    email: account.email,
    displayName: account.display_name,
    emailVerified: account.email_verified_at !== null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  );
}

function requestMetadata(request?: Request): AccountSessionContext {
  if (!request) return {};
  return {
    userAgent: request.headers.get('user-agent'),
    ipAddress: null,
  };
}

export async function registerAccount(
  input: { email: unknown; displayName?: unknown; password: unknown },
  request?: Request,
): Promise<{ account: AccountRecord; session: CreatedAccountSession }> {
  const email = normalizeAccountEmail(input.email);
  const displayName = readDisplayName(input.displayName, email);
  const password = readRegistrationPassword(input.password);
  const passwordHash = await hashPassword(password);
  const accountId = `acct:${randomUUID()}`;
  const { withTransaction } = await getAccountAuthPersistence();

  try {
    return await withTransaction(async (tx) => {
      const result = await tx.query<AccountRecord>(
        `INSERT INTO accounts (id, email, email_normalized, display_name, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, email, display_name, email_verified_at, disabled_at`,
        [accountId, email, email, displayName, passwordHash],
      );
      const account = result.rows[0];
      if (!account) throw new Error('account insert returned no row');
      const session = await createAccountSession(tx, account.id, requestMetadata(request));
      return { account, session };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new DuplicateAccountEmailError();
    throw error;
  }
}

export async function loginAccount(
  input: { email: unknown; password: unknown },
  request?: Request,
): Promise<{ account: AccountRecord; session: CreatedAccountSession }> {
  const email = normalizeAccountEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  const { queryable, withTransaction } = await getAccountAuthPersistence();
  const result = await queryable.query<AccountRecord & { password_hash: string }>(
    `SELECT id, email, display_name, email_verified_at, disabled_at, password_hash
       FROM accounts
      WHERE email_normalized = $1`,
    [email],
  );
  const account = result.rows[0];
  const passwordMatches = await verifyPassword(password, account?.password_hash);
  if (!account || !passwordMatches || account.disabled_at !== null) {
    throw new InvalidAccountCredentialsError();
  }

  const session = await withTransaction((tx) =>
    createAccountSession(tx, account.id, requestMetadata(request)),
  );
  return { account, session };
}
