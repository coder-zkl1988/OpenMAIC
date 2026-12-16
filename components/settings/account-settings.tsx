'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Loader2, LogIn, LogOut, UserRound, Wallet } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';

interface AccountMe {
  account?: { email?: string; displayName?: string };
}

interface Entitlement {
  credits?: { available?: number; reserved?: number };
  models?: { models?: { id: string }[] };
}

/**
 * The settings dialog's account section: sign in / register when the session
 * is absent, the account's name, credit balance and plan catalog when it is
 * present, and the membership & credits page for purchasing.
 *
 * Whole-page navigations (`/login`, `/register`, `/account`) rather than a
 * dialog: the auth pages carry their own layout, and a browser redirect back
 * from the checkout lands on `/account` anyway. On 404 (`ACCOUNT_AUTH_DISABLED`)
 * the section renders nothing — a deployment without account auth has no
 * account surface to show.
 */
export function AccountSettings({ onUnavailable }: { onUnavailable?: () => void }) {
  const { t } = useI18n();
  const [available, setAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [account, setAccount] = useState<AccountMe['account'] | null>(null);
  const [credits, setCredits] = useState<Entitlement['credits'] | null>(null);
  const [models, setModels] = useState<NonNullable<Entitlement['models']>['models']>([]);
  const [signingOut, setSigningOut] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const meResponse = await fetch('/api/auth/me', { cache: 'no-store' });
      if (meResponse.status === 404) {
        setAvailable(false);
        onUnavailable?.();
        return;
      }
      if (meResponse.ok) {
        const me = (await meResponse.json()) as AccountMe;
        setAccount(me.account ?? null);
        if (me.account) {
          const entitlementResponse = await fetch('/api/account/entitlement', {
            cache: 'no-store',
          });
          if (entitlementResponse.ok) {
            const entitlement = (await entitlementResponse.json()) as Entitlement;
            setCredits(entitlement.credits ?? null);
            setModels(entitlement.models?.models ?? []);
          }
        }
      }
    } catch {
      // The section degrades to signed-out; the pages themselves retry.
    } finally {
      setLoading(false);
    }
  }, [onUnavailable]);

  useEffect(() => {
    void load();
  }, [load]);

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
      setAccount(null);
      setCredits(null);
      setModels([]);
    } finally {
      setSigningOut(false);
    }
  }

  if (!available) return null;

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t('settings.account.loading')}
      </div>
    );
  }

  if (!account) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserRound className="size-4 text-primary" />
            {t('settings.account.signedOutTitle')}
          </CardTitle>
          <CardDescription>{t('settings.account.signedOutDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <a
            href="/login"
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <LogIn className="size-4" />
            {t('settings.account.signIn')}
          </a>
          <a
            href="/register"
            className="inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted"
          >
            {t('settings.account.register')}
          </a>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserRound className="size-4 text-primary" />
            {account.displayName || account.email}
          </CardTitle>
          <CardDescription>{account.email}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <a
            href="/account"
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Wallet className="size-4" />
            {t('settings.account.membership')}
          </a>
          <button
            type="button"
            onClick={() => void signOut()}
            disabled={signingOut}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-60"
          >
            {signingOut ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <LogOut className="size-4" />
            )}
            {t('settings.account.signOut')}
          </button>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t('settings.account.creditsTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center justify-between text-sm">
          <span>
            {t('settings.account.availableCredits', { count: credits?.available ?? 0 })}
            {(credits?.reserved ?? 0) > 0 && (
              <span className="text-muted-foreground">
                {' · '}
                {t('settings.account.reservedCredits', { count: credits?.reserved ?? 0 })}
              </span>
            )}
          </span>
          <span className="text-muted-foreground">
            {t('settings.account.modelCount', { count: models?.length ?? 0 })}
          </span>
        </CardContent>
      </Card>
    </div>
  );
}
