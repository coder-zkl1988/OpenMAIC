/** Whether the first-party account/session authenticator is enabled. */
export function isAccountAuthEnabled(): boolean {
  const value = process.env.ACCOUNT_AUTH_ENABLED?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/** The account owner namespace used by the identity seam. */
export const ACCOUNT_OWNER_PREFIX = 'acct:';

/**
 * Account authentication needs the server database. Keep this check in one
 * place so route handlers and the owner method fail consistently.
 */
export function requireAccountDatabaseUrl(): string {
  const value = process.env.DATABASE_URL?.trim();
  if (!value) {
    throw new Error('Account authentication requires DATABASE_URL.');
  }
  return value;
}
