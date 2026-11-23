'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { BadgeCheck, CreditCard, Loader2, Package, Wallet } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useI18n } from '@/lib/hooks/use-i18n';

interface PlanQuote {
  amount: number;
  list: number;
  credited: number;
  upgrade: boolean;
  priceLabel: string;
}

interface BillingData {
  subscription: {
    plan: string;
    planName: string;
    cycle: string | null;
    expiresAt: string | null;
  };
  credits: { available: number; reserved: number };
  plans: {
    id: string;
    name: string;
    credits: number;
    feats: readonly string[];
    prices: { m: number; y: number | null };
    current: boolean;
  }[];
  packs: { id: string; name: string; credits: number; price: number; priceLabel: string }[];
  quotes: Record<string, Record<'m' | 'y', PlanQuote>>;
  orders: {
    tradeNo: string;
    kind: string;
    item: string;
    amount: number;
    status: string;
    createdAt: string;
  }[];
}

const yuan = (fen: number) => `¥${(fen / 100).toFixed(2).replace(/\.?0+$/, '')}`;

const day = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
    : null;

/**
 * The billing page: current plan, credit balance, plan and pack cards with
 * server-priced quotes, and the purchase flow. Buying jumps to the Waffo
 * Pancake checkout; on return the page polls `GET /api/billing/checkout?trade=…`
 * until the payment notification settles the order — the redirect itself
 * never grants credits.
 */
export default function AccountPage() {
  const { t } = useI18n();
  const [data, setData] = useState<BillingData | null>(null);
  const [cycle, setCycle] = useState<'m' | 'y'>('m');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/billing', { cache: 'no-store' });
    if (response.ok) {
      const body = (await response.json()) as BillingData;
      setData(body);
      if (body.subscription.cycle === 'y') setCycle('y');
    } else if (response.status === 401) {
      window.location.href = `/login?next=${encodeURIComponent('/account')}`;
    } else {
      setError(t('billing.loadFailed'));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const pollOrder = useCallback(
    async (trade: string) => {
      setConfirming(trade);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const response = await fetch(`/api/billing/checkout?trade=${encodeURIComponent(trade)}`, {
          cache: 'no-store',
        });
        if (response.status === 404) {
          setError(t('billing.orderNotFound'));
          break;
        }
        if (response.ok) {
          const body = (await response.json()) as { status: string; name?: string };
          if (body.status === 'paid') {
            setError(null);
            await load();
            break;
          }
          if (body.status !== 'pending') {
            setError(t('billing.paymentIncomplete'));
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      setConfirming(null);
    },
    [load, t],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paid = params.get('billing');
    const trade = params.get('trade');
    if (paid === 'paid' && trade) {
      params.delete('billing');
      params.delete('trade');
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${params.toString() ? `?${params}` : ''}`,
      );
      void pollOrder(trade);
    }
  }, [pollOrder]);

  async function buy(body: Record<string, string>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      });
      const result = (await response.json().catch(() => ({}))) as {
        url?: string;
        error?: { message?: string };
      };
      if (!response.ok || !result.url) {
        setError(result.error?.message ?? t('billing.checkoutFailed'));
        return;
      }
      window.location.href = result.url;
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-dvh bg-page px-4 py-10 text-fg sm:py-16">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight">{t('billing.title')}</h1>
            <p className="mt-2 text-sm text-fg-tertiary">{t('billing.description')}</p>
          </div>
          <Link
            href="/"
            className="text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            {t('billing.backToApp')}
          </Link>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base">
                <BadgeCheck className="size-4 text-primary" />
                {t('billing.currentPlan')}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              {data ? (
                <>
                  <p className="font-medium">{data.subscription.planName}</p>
                  <p className="mt-1 text-fg-tertiary">
                    {data.subscription.expiresAt
                      ? t('billing.expiresOn', { date: day(data.subscription.expiresAt) ?? '' })
                      : t('billing.noSubscription')}
                  </p>
                </>
              ) : (
                '—'
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base">
                <Wallet className="size-4 text-primary" />
                {t('billing.creditBalance')}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              {data ? (
                <>
                  <p className="font-medium">
                    {t('billing.availableCredits', { count: data.credits.available })}
                  </p>
                  <p className="mt-1 text-fg-tertiary">
                    {t('billing.reservedCredits', { count: data.credits.reserved })}
                  </p>
                </>
              ) : (
                '—'
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base">
                <CreditCard className="size-4 text-primary" />
                {t('billing.paymentMethod')}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-fg-tertiary">
              {t('billing.paymentMethodNote')}
            </CardContent>
          </Card>
        </div>

        {error && (
          <p
            role="alert"
            className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </p>
        )}
        {confirming && (
          <p className="flex items-center gap-2 rounded-lg bg-primary/10 px-3 py-2 text-sm text-primary">
            <Loader2 className="size-4 animate-spin" />
            {t('billing.confirmingPayment')}
          </p>
        )}

        <div className="flex gap-2">
          {(['m', 'y'] as const).map((value) => (
            <Button
              key={value}
              variant={cycle === value ? 'default' : 'outline'}
              size="sm"
              onClick={() => setCycle(value)}
            >
              {value === 'm' ? t('billing.monthly') : t('billing.yearly')}
            </Button>
          ))}
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          {(data?.plans ?? []).map((plan) => {
            const quote = data?.quotes[plan.id]?.[cycle];
            const price = plan.prices[cycle];
            const purchasable = price != null && plan.id !== 'free';
            return (
              <Card
                key={plan.id}
                className={plan.current ? 'border-primary shadow-md shadow-primary/10' : undefined}
              >
                <CardHeader>
                  <CardTitle className="flex items-center justify-between text-base">
                    {plan.name}
                    {plan.current && (
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                        {t('billing.currentPlan')}
                      </span>
                    )}
                  </CardTitle>
                  {purchasable && price != null && (
                    <CardDescription>
                      {yuan(price)} / {cycle === 'm' ? t('billing.perMonth') : t('billing.perYear')}
                      {quote && quote.credited > 0 && (
                        <>
                          {' · '}
                          {t('billing.deducted', { amount: yuan(quote.credited) })}
                        </>
                      )}
                    </CardDescription>
                  )}
                  {plan.id === 'free' && (
                    <CardDescription>{t('billing.freeForever')}</CardDescription>
                  )}
                </CardHeader>
                <CardContent className="flex flex-col gap-3 text-sm">
                  <ul className="flex flex-col gap-1 text-fg-tertiary">
                    {plan.feats.map((feat) => (
                      <li key={feat}>· {feat}</li>
                    ))}
                  </ul>
                  {plan.id !== 'free' && (
                    <Button
                      className="w-full"
                      disabled={!data || busy || confirming !== null || !purchasable}
                      onClick={() => void buy({ plan: plan.id, cycle })}
                    >
                      {plan.current
                        ? quote?.upgrade
                          ? t('billing.changePlan')
                          : t('billing.renew')
                        : t('billing.buyNow')}
                    </Button>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>

        <section className="flex flex-col gap-3">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Package className="size-4 text-primary" />
            {t('billing.creditPacks')}
          </h2>
          <p className="text-sm text-fg-tertiary">{t('billing.creditPacksNote')}</p>
          <div className="grid gap-4 sm:grid-cols-3">
            {(data?.packs ?? []).map((pack) => (
              <Card key={pack.id}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">{pack.name}</CardTitle>
                  <CardDescription>{yuan(pack.price)}</CardDescription>
                </CardHeader>
                <CardContent>
                  <Button
                    className="w-full"
                    disabled={!data || busy || confirming !== null}
                    onClick={() => void buy({ pack: pack.id })}
                  >
                    {t('billing.buyNow')}
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">{t('billing.orders')}</h2>
          {data && data.orders.length === 0 && (
            <p className="text-sm text-fg-tertiary">{t('billing.noOrders')}</p>
          )}
          <div className="flex flex-col divide-y divide-line rounded-xl border border-line/70">
            {(data?.orders ?? []).map((order) => (
              <div
                key={order.tradeNo}
                className="flex items-center justify-between px-4 py-3 text-sm"
              >
                <span>{new Date(order.createdAt).toLocaleString('zh-CN')}</span>
                <span className="text-fg-tertiary">
                  {order.kind === 'pack'
                    ? (data?.packs.find((p) => p.id === order.item)?.name ?? order.item)
                    : (data?.plans.find((p) => p.id === order.item)?.name ?? order.item)}
                </span>
                <span>{yuan(order.amount)}</span>
                <span
                  className={
                    order.status === 'paid'
                      ? 'text-primary'
                      : order.status === 'failed'
                        ? 'text-destructive'
                        : 'text-fg-tertiary'
                  }
                >
                  {order.status === 'paid'
                    ? t('billing.orderPaid')
                    : order.status === 'failed'
                      ? t('billing.orderFailed')
                      : t('billing.orderPending')}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
