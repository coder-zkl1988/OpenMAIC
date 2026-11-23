/**
 * POST /api/billing/webhooks/pancake — the Waffo Pancake payment
 * notification endpoint (subscribe `order.completed` in the store's
 * webhook settings). No session cookie: the caller authenticates by the
 * RSA-SHA256 signature Waffo puts in `X-Waffo-Signature`, verified with the
 * configured environment's public key (`lib/server/billing/pancake.ts`).
 *
 * The raw body must be read before verification (`await req.text()`), and
 * only the verified text is parsed. 200 answers everything that verifies but
 * does not concern this store/mode/order — Pancake should not retry those;
 * 500 answers a settlement fault so Pancake retries. 401/400/503 are the
 * signature, parse, and configuration failures.
 */
import type { NextRequest } from 'next/server';

import {
  pancakeConfig,
  pancakePublicKey,
  verifyPancakeSignature,
} from '@/lib/server/billing/pancake';
import {
  billingPersistence,
  settlePancakeEvent,
  type PancakeEvent,
} from '@/lib/server/billing/orders';

export const runtime = 'nodejs';

const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export async function POST(req: NextRequest): Promise<Response> {
  let mode: 'prod' | 'test';
  try {
    mode = pancakeConfig().mode;
  } catch (error) {
    console.error('[billing/webhooks/pancake]', (error as Error).message);
    return text('not configured', 503);
  }
  const payload = await req.text();
  if (
    !verifyPancakeSignature(payload, req.headers.get('x-waffo-signature'), pancakePublicKey(mode))
  ) {
    return text('invalid signature', 401);
  }
  let event: PancakeEvent;
  try {
    event = JSON.parse(payload) as PancakeEvent;
  } catch {
    return text('bad request', 400);
  }
  try {
    const { pool } = await billingPersistence();
    await settlePancakeEvent(pool, event);
  } catch (error) {
    console.error(
      '[billing/webhooks/pancake]',
      event.eventType,
      event.data?.orderMerchantExternalId,
      error,
    );
    return text('retry', 500);
  }
  return text('OK');
}
