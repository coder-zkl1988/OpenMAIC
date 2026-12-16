/**
 * The product catalog for account billing: membership plans, credit packs,
 * prices, and the proration math a checkout is priced with.
 *
 * Data, not configuration: prices and plan definitions are written here as
 * code (like ipaper's `src/server/billing.ts`), never read from a provider or
 * a client. Amounts are integer fen (1/100 CNY) — the unit the Pancake
 * checkout is priced in; credits are the wallet's integer credit units, the
 * same unit generation runs reserve and capture.
 *
 * The spending engine is the wallet (`@openmaic/storage/billing/pg`): a
 * purchase — plan or pack — grants its credits with an idempotent ledger
 * entry, and a subscription row records the plan's window for the UI and the
 * entitlement read. There is no auto-renewal: buying again before expiry
 * extends it (see {@link planChange}).
 */

/** How a purchase reaches the wallet; drives settlement and the UI. */
export type PurchaseKind = 'plan' | 'pack';

export const PLAN_IDS = ['free', 'basic', 'pro', 'team'] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export type PaidPlan = Exclude<PlanId, 'free'>;
export type Cycle = 'm' | 'y';

export interface PlanDefinition {
  readonly name: string;
  /** Credits granted to the wallet per purchase (a month's worth, or a year's in one grant). */
  readonly credits: number;
  /** Storage/features copy for the plan card, verbatim UI data. */
  readonly feats: readonly string[];
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    name: '免费版',
    credits: 0,
    feats: ['生成额度 10 点', '基础课程模型', '课程导出'],
  },
  basic: {
    name: '基础版',
    credits: 2000,
    feats: ['生成额度 2,000 点', '全部课程模型', '图像生成', '课程导出'],
  },
  pro: {
    name: '专业版',
    credits: 8000,
    feats: [
      '生成额度 8,000 点',
      '全部课程模型',
      '图像与视频生成',
      '语音合成与转写',
      '优先生成队列',
    ],
  },
  team: {
    name: '团队版',
    credits: 30000,
    feats: [
      '生成额度 30,000 点',
      '全部课程模型',
      '图像与视频生成',
      '语音合成与转写',
      '优先生成队列',
    ],
  },
};

/**
 * Prices in fen. `y` is `null` for a plan that has no yearly price; the
 * monthly-only plan is only purchasable monthly.
 */
export const PRICES: Record<PaidPlan, { m: number; y: number | null }> = {
  basic: { m: 2900, y: 29000 },
  pro: { m: 9900, y: 99000 },
  team: { m: 29900, y: 299000 },
};

/** One-off credit packs: granted to the wallet, valid independently of any plan. */
export const PACKS = {
  pack500: { name: '点数包 500 点', credits: 500, price: 1500 },
  pack2000: { name: '点数包 2,000 点', credits: 2000, price: 4900 },
  pack5000: { name: '点数包 5,000 点', credits: 5000, price: 10900 },
} as const;
export type PackId = keyof typeof PACKS;

export const PACK_IDS = Object.keys(PACKS) as readonly PackId[];

/** Months a plan purchase covers: monthly buys 1, yearly buys 12. */
export function cycleMonths(cycle: Cycle): number {
  return cycle === 'y' ? 12 : 1;
}

/** Upgrades charge at least this many fen even when credit covers the list price. */
export const MIN_PAY = 100;

export const CURRENCY = 'CNY';

export function isPlan(value: string): value is PlanId {
  return (PLAN_IDS as readonly string[]).includes(value);
}

export function isPack(value: string): value is PackId {
  return (PACK_IDS as readonly string[]).includes(value);
}

export function isCycle(value: string): value is Cycle {
  return value === 'm' || value === 'y';
}

/** A purchase a checkout request may name, after validation. */
export type PurchaseIntent =
  | { kind: 'plan'; plan: PaidPlan; cycle: Cycle }
  | { kind: 'pack'; pack: PackId };

export function readPurchaseIntent(input: {
  plan?: unknown;
  cycle?: unknown;
  pack?: unknown;
}): PurchaseIntent | null {
  if (typeof input.pack === 'string' && isPack(input.pack)) {
    return { kind: 'pack', pack: input.pack };
  }
  if (typeof input.plan === 'string' && isPlan(input.plan) && input.plan !== 'free') {
    if (typeof input.cycle !== 'string' || !isCycle(input.cycle)) return null;
    if (PRICES[input.plan][input.cycle] == null) return null;
    return { kind: 'plan', plan: input.plan, cycle: input.cycle };
  }
  return null;
}

// —— 当前方案与补差价 ——

/** The subscription row as settlement and the entitlement read see it. */
export interface SubscriptionState {
  plan: PlanId;
  cycle: Cycle | null;
  startedAt: number | null;
  expiresAt: number | null;
}

export const FREE_SUBSCRIPTION: SubscriptionState = {
  plan: 'free',
  cycle: null,
  startedAt: null,
  expiresAt: null,
};

/** Monthly price in fen for the plan's cycle: a year bought monthly is its yearly price over 12. */
export function monthlyPrice(plan: PaidPlan, cycle: Cycle | null): number {
  if (cycle === 'y' && PRICES[plan].y != null) return PRICES[plan].y / 12;
  return PRICES[plan].m;
}

/**
 * The current plan's remaining value in fen: remaining months at the cycle's
 * monthly price. An expired or absent subscription has no value.
 */
export function remainingCreditOf(sub: SubscriptionState, now: number): number {
  if (sub.plan === 'free' || !sub.expiresAt || sub.expiresAt <= now) return 0;
  return Math.round(monthsBetween(now, sub.expiresAt) * monthlyPrice(sub.plan, sub.cycle));
}

function tier(plan: PlanId): number {
  return PLAN_IDS.indexOf(plan);
}

// 月运算：整月取月末对齐（1 月 31 日加一个月是 2 月 28/29 日），零头按日历月长度折算，两者互逆。

export function addMonths(timestamp: number, months: number): number {
  const d = new Date(timestamp);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(
    Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()),
  );
  return d.getTime();
}

function addMonthsFrac(timestamp: number, months: number): number {
  const whole = Math.floor(months);
  const anchor = addMonths(timestamp, whole);
  return anchor + Math.round((months - whole) * (addMonths(timestamp, whole + 1) - anchor));
}

export function monthsBetween(from: number, to: number): number {
  let whole = 0;
  while (addMonths(from, whole + 1) <= to) whole += 1;
  const anchor = addMonths(from, whole);
  return whole + (to - anchor) / (addMonths(from, whole + 1) - anchor);
}

/**
 * What buying `plan` for `cycle` costs now, against a subscription the buyer
 * already holds. An upgrade — a higher tier, or the same plan moving monthly →
 * yearly — deducts the remaining value from the list price (never below
 * {@link MIN_PAY}); everything else pays the list price.
 */
export function planPrice(
  sub: SubscriptionState,
  plan: PaidPlan,
  cycle: Cycle,
  now: number,
): { list: number; credit: number; credited: number; amount: number; upgrade: boolean } {
  const list = PRICES[plan][cycle] ?? 0;
  const credit = remainingCreditOf(sub, now);
  const upgrade =
    credit > 0 &&
    sub.plan !== 'free' &&
    (tier(plan) > tier(sub.plan) || (plan === sub.plan && sub.cycle === 'm' && cycle === 'y'));
  const credited = upgrade ? Math.max(0, Math.min(credit, list - MIN_PAY)) : 0;
  return { list, credit, credited, amount: list - credited, upgrade };
}

/**
 * The subscription window a purchase produces. Without a deduction, the same
 * plan and cycle renews from the current expiry; anything else starts now,
 * with the undeducted remainder of the old plan's value folded in as time.
 */
export function planChange(
  sub: SubscriptionState,
  plan: PaidPlan,
  months: number,
  now: number,
  credited = 0,
): { cycle: Cycle; renew: boolean; rest: number; startedAt: number; expiresAt: number } {
  const cycle: Cycle = months % 12 ? 'm' : 'y';
  const startedAt = sub.plan === plan && sub.startedAt ? sub.startedAt : now;
  if (
    !credited &&
    sub.plan === plan &&
    sub.cycle === cycle &&
    sub.expiresAt &&
    sub.expiresAt > now
  ) {
    return {
      cycle,
      renew: true,
      rest: 0,
      startedAt,
      expiresAt: addMonths(sub.expiresAt, months),
    };
  }
  const rest = remainingCreditOf(sub, now) - credited;
  return {
    cycle,
    renew: false,
    rest,
    startedAt,
    expiresAt: addMonthsFrac(now, Math.max(0, months + rest / monthlyPrice(plan, cycle))),
  };
}

/** The checkout payload for an intent: item, months, price. Priced server-side only. */
export function checkoutPrice(
  intent: PurchaseIntent,
  sub: SubscriptionState,
  now: number,
): { item: string; kind: PurchaseKind; months: number; amount: number; credited: number } {
  if (intent.kind === 'pack') {
    const pack = PACKS[intent.pack];
    return { item: intent.pack, kind: 'pack', months: 0, amount: pack.price, credited: 0 };
  }
  const months = cycleMonths(intent.cycle);
  const price = planPrice(sub, intent.plan, intent.cycle, now);
  return {
    item: intent.plan,
    kind: 'plan',
    months,
    amount: price.amount,
    credited: price.credited,
  };
}

/** Fen as a yuan string: `9.9`, `29`, `1360.1`. */
export function money(fen: number): string {
  const [whole, decimals] = (fen / 100)
    .toFixed(2)
    .replace(/\.?0+$/, '')
    .split('.');
  return `¥${Number(whole)}${decimals ? `.${decimals}` : ''}`;
}

/**
 * The yuan amount a Pancake checkout is priced with: the checkout prices in
 * yuan with two decimals, the order keeps fen.
 */
export function yuanAmount(fen: number): string {
  return (fen / 100).toFixed(2);
}
