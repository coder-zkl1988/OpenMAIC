'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, useState } from 'react';
import { ArrowRight, Loader2, LockKeyhole, UserRoundPlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/hooks/use-i18n';

async function register(payload: Record<string, string>) {
  const response = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'Registration failed');
}

export default function RegisterPage() {
  const { t } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError(t('account.passwordMismatch'));
      return;
    }
    setSubmitting(true);
    try {
      await register({ email, displayName, password });
      const next = searchParams.get('next');
      router.replace(next?.startsWith('/') ? next : '/');
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('account.registrationFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-dvh bg-page px-4 py-10 text-fg sm:py-16">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6">
        <div className="text-center">
          <Link href="/" className="text-sm font-semibold tracking-tight text-fg">
            OpenMAIC
          </Link>
          <h1 className="mt-6 text-3xl font-semibold tracking-tight">
            {t('account.registerTitle')}
          </h1>
          <p className="mt-2 text-sm text-fg-tertiary">{t('account.registerDescription')}</p>
        </div>

        <Card className="border-line/70 shadow-xl shadow-black/5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <UserRoundPlus className="size-4 text-primary" />
              {t('account.createAccount')}
            </CardTitle>
            <CardDescription>{t('account.registerHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="space-y-4" onSubmit={submit}>
              <label className="block space-y-1.5 text-sm font-medium">
                <span>{t('account.email')}</span>
                <Input
                  autoComplete="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </label>
              <label className="block space-y-1.5 text-sm font-medium">
                <span>{t('account.displayName')}</span>
                <Input
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
              <label className="block space-y-1.5 text-sm font-medium">
                <span>{t('account.password')}</span>
                <Input
                  autoComplete="new-password"
                  type="password"
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </label>
              <label className="block space-y-1.5 text-sm font-medium">
                <span>{t('account.confirmPassword')}</span>
                <Input
                  autoComplete="new-password"
                  type="password"
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                />
              </label>
              {error && (
                <p
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  {error}
                </p>
              )}
              <Button className="w-full" type="submit" disabled={submitting}>
                {submitting ? <Loader2 className="animate-spin" /> : <LockKeyhole />}
                {submitting ? t('account.creatingAccount') : t('account.createAccount')}
                {!submitting && <ArrowRight className="ml-auto" />}
              </Button>
            </form>
          </CardContent>
        </Card>

        <p className="text-center text-sm text-fg-tertiary">
          {t('account.haveAccount')}{' '}
          <Link
            href={`/login${searchParams.get('next') ? `?next=${encodeURIComponent(searchParams.get('next')!)}` : ''}`}
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            {t('account.signIn')}
          </Link>
        </p>
      </div>
    </main>
  );
}
