import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';
import type { Queryable } from '@openmaic/storage/runtime/pg';

/**
 * Core account and session storage. Account ids are opaque UUIDs in the
 * `acct:<uuid>` namespace; the owner identity seam can therefore use the same
 * stable value without learning account-table details.
 *
 * Session credentials are stored only as SHA-256 digests by the account auth
 * service. This schema intentionally contains no provider credentials or
 * billing state; those are separate concerns with their own owner-scoped
 * stores.
 */
export const ACCOUNT_AUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified_at TIMESTAMPTZ,
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  user_agent TEXT,
  ip_address TEXT
);

CREATE INDEX IF NOT EXISTS account_sessions_account_live_idx
  ON account_sessions (account_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS account_sessions_expiry_idx
  ON account_sessions (expires_at)
  WHERE revoked_at IS NULL;
`;

export const ACCOUNT_AUTH_MIGRATIONS: SchemaMigrationSet = {
  store: 'account-auth',
  migrations: [{ version: 1, name: 'baseline', up: ACCOUNT_AUTH_SCHEMA, transaction: false }],
};

export async function ensureAccountAuthSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, ACCOUNT_AUTH_MIGRATIONS);
}
