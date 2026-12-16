/**
 * Generation billing configuration (the feature gate) and how a billing
 * refusal is mapped to a start response: pure unit ground, no database.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_BILLING_RESERVATION_TTL_HOURS,
  generationBillingConfig,
} from '@/lib/server/billing/config';
import { GenerationBillingRefusedError } from '@/lib/server/billing/errors';
import { startRefusal } from '@/lib/server/generation/run/start';

const CREDITS = 'OPENMAIC_BILLING_CREDITS_PER_RUN';
const TTL = 'OPENMAIC_BILLING_RESERVATION_TTL_HOURS';

afterEach(() => {
  delete process.env[CREDITS];
  delete process.env[TTL];
});

describe('generationBillingConfig', () => {
  it('is off until a price is named', () => {
    expect(generationBillingConfig()).toEqual({
      enabled: false,
      creditsPerRun: 0,
      reservationTtlMs: DEFAULT_BILLING_RESERVATION_TTL_HOURS * 60 * 60 * 1000,
    });
  });

  it('is on exactly when the price is a positive integer', () => {
    process.env[CREDITS] = '10';
    expect(generationBillingConfig()).toMatchObject({ enabled: true, creditsPerRun: 10 });
    process.env[CREDITS] = '1';
    expect(generationBillingConfig()).toMatchObject({ enabled: true, creditsPerRun: 1 });
  });

  it.each(['0', '-1', '1.5', 'ten'])(
    'refuses a malformed price (%s) instead of quietly staying off',
    (raw) => {
      process.env[CREDITS] = raw;
      expect(() => generationBillingConfig()).toThrow(/OPENMAIC_BILLING_CREDITS_PER_RUN/);
    },
  );

  it('treats an empty price as unset (off), like the other environment helpers', () => {
    process.env[CREDITS] = '';
    expect(generationBillingConfig()).toMatchObject({ enabled: false, creditsPerRun: 0 });
  });

  it('defaults the reservation ttl and takes an override', () => {
    process.env[CREDITS] = '5';
    expect(generationBillingConfig().reservationTtlMs).toBe(
      DEFAULT_BILLING_RESERVATION_TTL_HOURS * 60 * 60 * 1000,
    );
    process.env[TTL] = '1';
    expect(generationBillingConfig().reservationTtlMs).toBe(60 * 60 * 1000);
  });

  it('refuses a malformed reservation ttl', () => {
    process.env[CREDITS] = '5';
    process.env[TTL] = 'soon';
    expect(() => generationBillingConfig()).toThrow(/OPENMAIC_BILLING_RESERVATION_TTL_HOURS/);
  });
});

describe('startRefusal mapping of billing refusals', () => {
  it('answers an insufficient balance with 402 INSUFFICIENT_CREDITS', () => {
    const refusal = startRefusal(
      new GenerationBillingRefusedError(
        'insufficient-credits',
        'This account does not have the 10 credits a course generation costs.',
      ),
    );
    expect(refusal).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      status: 402,
      message: 'This account does not have the 10 credits a course generation costs.',
    });
  });

  it('answers an owner without a billing account with 403 BILLING_ACCOUNT_REQUIRED', () => {
    const refusal = startRefusal(
      new GenerationBillingRefusedError('account-required', 'Sign in with an account.'),
    );
    expect(refusal).toMatchObject({
      code: 'BILLING_ACCOUNT_REQUIRED',
      status: 403,
      message: 'Sign in with an account.',
    });
  });

  it('leaves every other error unmapped', () => {
    expect(startRefusal(new Error('boom'))).toBeNull();
  });
});
