import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Queryable, WithTransaction } from '@openmaic/storage/runtime/pg';

import { requireAccountDatabaseUrl } from './config';
import { cookiesAreSecure } from '@/lib/server/cookie-secure';

export const ACCOUNT_SESSION_COOKIE = 'openmaic_session';
export const ACCOUNT_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const ACCOUNT_SESSION_RENEW_THRESHOLD_SECONDS = 7 * 24 * 60 * 60;

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT_ID_PATTERN =
  /^acct:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AccountRecord {
  [key: string]: unknown;
  id: string;
  email: string;
  display_name: string;
  email_verified_at: string | Date | null;
  disabled_at: string | Date | null;
}

export interface AuthenticatedAccount extends AccountRecord {
  sessionId: string;
  sessionExpiresAt: string | Date;
  renewed: boolean;
}

export interface CreatedAccountSession {
  sessionId: string;
  token: string;
  expiresAt: Date;
}

function quoteCookieValue(value: string): string {
  return encodeURIComponent(value);
}

function readCookie(headers: Headers, name: string): string | undefined {
  const raw = headers.get('cookie');
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    const cookieName = (separator < 0 ? trimmed : trimmed.slice(0, separator)).trim();
    if (cookieName !== name) continue;
    if (separator < 0) return '';
    const encodedValue = trimmed.slice(separator + 1).trim();
    try {
      return decodeURIComponent(encodedValue);
    } catch {
      // Preserve the fact that the credential was presented. Returning the raw
      // malformed value makes the owner method answer `invalid`, rather than
      // silently treating a broken account cookie as anonymous.
      return encodedValue;
    }
  }
  return undefined;
}

export function readAccountSessionToken(headers: Headers): string | undefined {
  return readCookie(headers, ACCOUNT_SESSION_COOKIE);
}

export function isAccountSessionToken(value: unknown): value is string {
  return typeof value === 'string' && SESSION_TOKEN_PATTERN.test(value);
}

export function isAccountOwnerId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value);
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function accountSessionCookieHeader(
  token: string,
  maxAge = ACCOUNT_SESSION_MAX_AGE_SECONDS,
): string {
  const secure = cookiesAreSecure() ? '; Secure' : '';
  return `${ACCOUNT_SESSION_COOKIE}=${quoteCookieValue(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearAccountSessionCookieHeader(): string {
  const secure = cookiesAreSecure() ? '; Secure' : '';
  return `${ACCOUNT_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function accountSessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: ACCOUNT_SESSION_MAX_AGE_SECONDS,
    secure: cookiesAreSecure(),
  };
}

export function accountOwnerId(accountId: string): string {
  if (!isAccountOwnerId(accountId)) {
    throw new Error(`Invalid account owner id: ${accountId}`);
  }
  return accountId;
}

export function accountIdFromOwnerId(ownerId: string): string | undefined {
  return isAccountOwnerId(ownerId) ? ownerId : undefined;
}

export async function createAccountSession(
  queryable: Queryable,
  accountId: string,
  metadata: { userAgent?: string | null; ipAddress?: string | null } = {},
): Promise<CreatedAccountSession> {
  const sessionId = `sess:${randomUUID()}`;
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ACCOUNT_SESSION_MAX_AGE_SECONDS * 1000);
  await queryable.query(
    `INSERT INTO account_sessions
       (id, account_id, token_hash, expires_at, user_agent, ip_address)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      sessionId,
      accountId,
      hashSessionToken(token),
      expiresAt,
      metadata.userAgent ?? null,
      metadata.ipAddress ?? null,
    ],
  );
  return { sessionId, token, expiresAt };
}

export async function revokeAccountSession(queryable: Queryable, token: string): Promise<boolean> {
  if (!isAccountSessionToken(token)) return false;
  const result = await queryable.query(
    `UPDATE account_sessions
        SET revoked_at = now()
      WHERE token_hash = $1
        AND revoked_at IS NULL
      RETURNING id`,
    [hashSessionToken(token)],
  );
  return result.rows.length > 0;
}

function needsRenewal(expiresAt: string | Date): boolean {
  const timestamp = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(expiresAt);
  if (!Number.isFinite(timestamp)) return false;
  return timestamp - Date.now() <= ACCOUNT_SESSION_RENEW_THRESHOLD_SECONDS * 1000;
}

/** Resolve a presented token and extend it only when it is close to expiry. */
export async function authenticateAccountSession(
  queryable: Queryable,
  token: string,
): Promise<AuthenticatedAccount | null> {
  if (!isAccountSessionToken(token)) return null;
  const result = await queryable.query<
    AccountRecord & { session_id: string; session_expires_at: string | Date }
  >(
    `SELECT a.id, a.email, a.display_name, a.email_verified_at, a.disabled_at,
            s.id AS session_id, s.expires_at AS session_expires_at
       FROM account_sessions s
       JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
        AND a.disabled_at IS NULL`,
    [hashSessionToken(token)],
  );
  const row = result.rows[0];
  if (!row) return null;

  const renewed = needsRenewal(row.session_expires_at);
  if (renewed) {
    await queryable.query(
      `UPDATE account_sessions
          SET expires_at = now() + ($2::bigint * interval '1 second'),
              last_seen_at = now()
        WHERE id = $1
          AND revoked_at IS NULL
          AND expires_at > now()`,
      [row.session_id, ACCOUNT_SESSION_MAX_AGE_SECONDS],
    );
  }
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    email_verified_at: row.email_verified_at,
    disabled_at: row.disabled_at,
    sessionId: row.session_id,
    sessionExpiresAt: row.session_expires_at,
    renewed,
  };
}

export async function getAccountById(
  queryable: Queryable,
  accountId: string,
): Promise<AccountRecord | null> {
  const result = await queryable.query<AccountRecord>(
    `SELECT id, email, display_name, email_verified_at, disabled_at
       FROM accounts
      WHERE id = $1`,
    [accountId],
  );
  return result.rows[0] ?? null;
}

export interface AccountAuthPersistence {
  queryable: Queryable;
  withTransaction: WithTransaction;
}

export async function getAccountAuthPersistence(): Promise<AccountAuthPersistence> {
  const databaseUrl = requireAccountDatabaseUrl();
  const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
  const provider = await getServerPersistenceProvider(databaseUrl);
  return {
    queryable: provider.pool as unknown as Queryable,
    withTransaction: provider.withTransaction,
  };
}

/** @deprecated Use getAccountAuthPersistence so writes can share a pinned transaction. */
export async function getAccountAuthQueryable(): Promise<Queryable> {
  return (await getAccountAuthPersistence()).queryable;
}
