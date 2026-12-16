import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { ensureBillingSchema } from '@openmaic/storage/billing/pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConnectableQueryable } from '@openmaic/storage/server/reference';
import type { OwnerAuthMethod } from '@/lib/server/identity/types';

/**
 * GET /api/account/entitlement on the real route, owner seam and an in-memory
 * PostgreSQL: each account reads only its own wallet, a principal that names
 * no account (the anonymous fallback, a shared team owner, a missing or
 * invalid credential) is refused without data, account authentication off
 * answers the account surfaces' 404, the answer is `private, no-store`, and
 * the body is exactly the public DTO — never a provider id, an endpoint or a
 * credential, whatever the workspace's model configuration holds.
 */

class PGlitePool {
  constructor(readonly db: PGlite) {}
  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }
  async connect() {
    return {
      query: (text: string, params?: unknown[]) => this.db.query(text, params),
      release() {},
    };
  }
  async end() {
    await this.db.close();
  }
}

/** The `acct:<uuid>` ids the account session method mints (`owner-method.ts`). */
const ACCOUNT_A = 'acct:3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ACCOUNT_B = 'acct:c109b7d3-9e2c-4c66-9d48-7b1a2f0e5d42';

const accountSessionMethod: OwnerAuthMethod = {
  name: 'test-account-session',
  authenticate: async (req) => {
    const account = req.headers.get('x-test-account');
    if (!account) return { status: 'not-applicable' };
    if (account === 'guest-1') {
      // The anonymous fallback the owner seam serves when no account session
      // is presented.
      return {
        status: 'authenticated',
        principal: {
          ownerId: 'anon:guest-1',
          kind: 'anonymous',
          roles: new Set(),
          assurance: 'unverified-legacy',
        },
      };
    }
    if (account === 'shared') {
      // A non-anonymous principal that still names no account: the shared
      // team owner (account auth off, a fixed team owner instead).
      return {
        status: 'authenticated',
        principal: {
          ownerId: 'shared:team',
          kind: 'user',
          roles: new Set(),
          assurance: 'unverified-legacy',
        },
      };
    }
    return {
      status: 'authenticated',
      principal: {
        ownerId: account === 'a' ? ACCOUNT_A : ACCOUNT_B,
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
      },
    };
  },
};

const SECRET = 'sk-entitlement-test-secret-9913';
const ENDPOINT = 'https://provider.internal.example/v1';

describe('/api/account/entitlement', () => {
  let pool: PGlitePool;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://entitlement-${randomUUID()}`);
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'route-test-instance-secret');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    // Account auth off at the registry, the way a host that requires its own
    // credential configures the seam; the flag-only cases stub it below.
    configureOwnerAuthentication({ methods: [accountSessionMethod], anonymousFallback: false });
    const { resetInstanceKeyForTests } = await import('@/lib/server/secret-box');
    resetInstanceKeyForTests();
  });

  afterEach(async () => {
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    await pool.end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function seedWallet(accountId: string, balance: number, reserved = 0) {
    await ensureBillingSchema(pool as unknown as ConnectableQueryable);
    await pool.query(
      'INSERT INTO billing_wallets (account_id, balance, reserved) VALUES ($1, $2, $3)',
      [accountId, balance, reserved],
    );
  }

  async function get(account: string | undefined, search = '') {
    const { GET } = await import('@/app/api/account/entitlement/route');
    const headers = new Headers(account ? { 'x-test-account': account } : {});
    return GET(
      new Request(`http://localhost/api/account/entitlement${search}`, {
        headers,
      }) as never,
    );
  }

  it('reads each account its own wallet and nothing of another account', async () => {
    await seedWallet(ACCOUNT_A, 500, 120);
    await seedWallet(ACCOUNT_B, 7);

    const a = await (await get('a')).json();
    expect(a.credits).toEqual({ available: 500, reserved: 120 });
    expect(a.account).toEqual({ status: 'active' });
    expect(JSON.stringify(a)).not.toContain('c109b7d3');

    const b = await (await get('b')).json();
    expect(b.credits).toEqual({ available: 7, reserved: 0 });
    expect(b.account).toEqual({ status: 'active' });
    expect(JSON.stringify(b)).not.toContain('3f2504e0');
  });

  it('serves an account the query string can never select another', async () => {
    await seedWallet(ACCOUNT_A, 500);
    await seedWallet(ACCOUNT_B, 7);

    const response = await get('a', `?accountId=${encodeURIComponent(ACCOUNT_B)}`);
    expect(response.status).toBe(200);
    const a = await response.json();
    expect(a.credits).toEqual({ available: 500, reserved: 0 });
    expect(JSON.stringify(a)).not.toContain('c109b7d3');
  });

  it('refuses an anonymous owner without data', async () => {
    const response = await get('guest-1');
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({
      error: { code: 'ACCOUNT_REQUIRED', message: expect.any(String) },
    });
    expect(JSON.stringify(body)).not.toContain('credits');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('refuses a principal that names no account, without data', async () => {
    const response = await get('shared');
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({
      error: { code: 'ACCOUNT_REQUIRED', message: expect.any(String) },
    });
    expect(JSON.stringify(body)).not.toContain('credits');
  });

  it('refuses a request that presents no account credential at all', async () => {
    const response = await get(undefined);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'INVALID_CREDENTIAL', message: 'invalid owner credential' },
    });
  });

  it('answers 404 without data when account authentication is disabled', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', '');
    const response = await get('a');
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toEqual({
      error: { code: 'ACCOUNT_AUTH_DISABLED', message: expect.any(String) },
    });
    expect(JSON.stringify(body)).not.toContain('credits');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers 404 when server persistence is not configured', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const { GET } = await import('@/app/api/account/entitlement/route');
    const response = await GET(new Request('http://localhost/api/account/entitlement') as never);
    expect(response.status).toBe(404);
  });

  it('marks every answer of its own private and no-store', async () => {
    await seedWallet(ACCOUNT_A, 0);
    const ok = await get('a');
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    const refused = await get('guest-1');
    expect(refused.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers exactly the public DTO, holding no provider id, endpoint or credential', async () => {
    const { saveWorkspaceModelConfig } = await import('@/lib/persistence/workspace-model-config');
    await saveWorkspaceModelConfig(
      pool as unknown as ConnectableQueryable,
      ACCOUNT_A,
      {
        providers: { mine: { preset: 'openai', apiKey: SECRET, baseUrl: ENDPOINT } },
      },
      null,
    );

    const response = await get('a');
    expect(response.status).toBe(200);
    const dto = await response.json();
    expect(Object.keys(dto)).toEqual(['schema', 'revision', 'account', 'credits', 'models']);
    expect(Object.keys(dto.account)).toEqual(['status']);
    expect(Object.keys(dto.credits)).toEqual(['available', 'reserved']);
    expect(Object.keys(dto.models)).toEqual(['schema', 'revision', 'capabilities', 'models']);
    // The account has no subscription, so the read serves the free tier's
    // static catalog — product data only, never the workspace's provider
    // configuration seeded above.
    expect(dto.models.models).toEqual([
      { id: 'openmaic.basic', capabilities: ['chat', 'document'] },
    ]);
    expect(dto.schema).toBe('openmaic.account-entitlement/v1');
    expect(dto.revision).toBe(1);

    const serialized = JSON.stringify(dto);
    for (const forbidden of [
      SECRET,
      ENDPOINT,
      ACCOUNT_A,
      'apiKey',
      'baseUrl',
      'providerId',
      'registryId',
      'credentials',
      'ownerId',
      'accountId',
      'preset',
      'slots',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('creates the billing tables on the first read, not at provider bootstrap', async () => {
    const present = async () =>
      (
        await pool.query(
          "SELECT 1 FROM information_schema.tables WHERE table_name = 'billing_wallets'",
        )
      ).rows.length;
    expect(await present()).toBe(0);

    // The provider bootstrap created every other store's tables; the billing
    // tables appear when this route first reads the wallet.
    const response = await get('a');
    expect(response.status).toBe(200);
    expect(await present()).toBe(1);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({ credits: { available: 0, reserved: 0 } }),
    );
  });
});
