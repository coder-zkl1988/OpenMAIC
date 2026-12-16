import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Temporary probe: does ACCOUNT_AUTH_ENABLED=true combine with the built-in
// catch-all owner modes at boot? Calls exactly what validateBootConfiguration
// does, in the same order, without the full register() side effects.
vi.mock('@/lib/server/generation/run/runner', () => ({
  startGenerationRunner: () => ({ workerId: 'test', wake: () => {}, stop: async () => {} }),
}));
vi.mock('@/lib/server/materials/extraction', () => ({
  startOwnerMaterialExtractor: () => ({ workerId: 'test', wake: () => {}, stop: async () => {} }),
}));
vi.mock('@/lib/server/legacy-classroom-import', () => ({
  startLegacyClassroomImport: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', () => ({ startSchemaBootCheck: vi.fn() }));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({
  startAssetCollectorSchedule: vi.fn(),
}));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/config/feature-flags', () => ({ isAgentRuntimeConfigured: () => false }));

beforeEach(() => {
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('DATABASE_URL', 'postgres://boot-probe/openmaic');
});

async function bootLikeInstrumentation(): Promise<
  'configured' | 'sharedTeam' | 'singleUser' | 'anonymousCookie'
> {
  const { isAccountAuthEnabled } = await import('@/lib/server/account-auth/config');
  if (isAccountAuthEnabled()) {
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    const { accountSessionAuthMethod } = await import('@/lib/server/account-auth/owner-method');
    configureOwnerAuthentication({ methods: [accountSessionAuthMethod] });
  }
  const { validateOwnerIdentityConfiguration } = await import('@/lib/server/identity/registry');
  return validateOwnerIdentityConfiguration();
}

afterEach(async () => {
  vi.unstubAllEnvs();
  const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
  resetOwnerAuthenticationForTests();
});

describe('probe: account auth registration at boot', () => {
  it('account auth alone: registers, mode configured', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
    await expect(bootLikeInstrumentation()).resolves.toBe('configured');
  });

  it('account auth + PERSISTENCE_SHARED_OWNER_ID', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', 'team');
    let error: unknown;
    try {
      await bootLikeInstrumentation();
    } catch (caught) {
      error = caught;
    }
    console.log(
      'SHARED-OWNER CONFLICT ERROR:',
      (error as Error)?.message ?? '(none — validated ok)',
    );
    expect(error).toBeDefined();
  });

  it('account auth + OWNER_SINGLE_USER', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    let error: unknown;
    try {
      await bootLikeInstrumentation();
    } catch (caught) {
      error = caught;
    }
    console.log(
      'SINGLE-USER CONFLICT ERROR:',
      (error as Error)?.message ?? '(none — validated ok)',
    );
    expect(error).toBeDefined();
  });

  it('account auth + OWNER_SINGLE_USER=false: no conflict', async () => {
    vi.stubEnv('ACCOUNT_AUTH_ENABLED', 'true');
    vi.stubEnv('OWNER_SINGLE_USER', 'false');
    await expect(bootLikeInstrumentation()).resolves.toBe('configured');
  });
});
