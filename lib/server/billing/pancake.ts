/**
 * Waffo Pancake checkout API calls (merchant RSA signing) and payment
 * notification signature verification — the same protocol as the reference
 * implementation in the ipaper project (`src/server/pancake.ts`), adapted to
 * this repository's conventions. Only `node:crypto` and `fetch` are used.
 *
 * Requests: POST JSON with `X-Merchant-Id`, `X-Timestamp` (seconds),
 * `X-Signature` = base64(RSA-SHA256(privateKey, "POST\npath\ntimestamp\nbase64(sha256(body)))").
 * Responses are `{ data, errors?, warnings? }`.
 *
 * Notifications carry `X-Waffo-Signature: t=<ms>,v1=<base64>`, verified with
 * Waffo's RSA-SHA256 public key over `"t.payload"`. One key per environment
 * (the keys are the SDK's published ones, not secrets); only notifications of
 * the configured environment (`WAFFO_PANCAKE_MODE`) are accepted.
 *
 * Configuration: `WAFFO_PANCAKE_MERCHANT_ID`, `WAFFO_PANCAKE_PRIVATE_KEY`
 * (PEM or bare base64), `WAFFO_PANCAKE_STORE_ID` (`STO_…`),
 * `WAFFO_PANCAKE_PRODUCT_ID` (`PROD_…`), `WAFFO_PANCAKE_MODE` (`prod`/`test`,
 * default `prod`). Credentials stay server-side; nothing here is reachable
 * from the browser bundle.
 */
import { createHash, createPrivateKey, createSign, createVerify } from 'node:crypto';

const API = 'https://api.waffo.ai';

/** A notification older/newer than this versus the current time is a replay. */
const TOLERANCE_MS = 5 * 60 * 1000;

const PUBLIC_KEYS: Record<'prod' | 'test', string> = {
  prod: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz+xApdTIb4ua+DgZKQ54
iBsD82ybyhGCLRETONW4Jgbb3A8DUM1LqBk6r/CmTOCHqLalTQHNigvP3R5zkDNX
iRJz6gA4MJ/+8K0+mnEE2RISQzN+Qu65TNd6svb+INm/kMaftY4uIXr6y6kchtTJ
dwnQhcKdAL2v7h7IFnkVelQsKxDdb2PqX8xX/qwd01iXvMcpCCaXovUwZsxH2QN5
ZKBTseJivbhUeyJCco4fdUyxOMHe2ybCVhyvim2uxAl1nkvL5L8RCWMCAV55LLo0
9OhmLahz/DYNu13YLVP6dvIT09ZFBYU6Owj1NxdinTynlJCFS9VYwBgmftosSE1U
dwIDAQAB
-----END PUBLIC KEY-----`,
  test: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxnmRY6yMMA3lVqmAU6ZG
b1sjL/+r/z6E+ZjkXaDAKiqOhk9rpazni0bNsGXwmftTPk9jy2wn+j6JHODD/WH/
SCnSfvKkLIjy4Hk7BuCgB174C0ydan7J+KgXLkOwgCAxxB68t2tezldwo74ZpXgn
F49opzMvQ9prEwIAWOE+kV9iK6gx/AckSMtHIHpUesoPDkldpmFHlB2qpf1vsFTZ
5kD6DmGl+2GIVK01aChy2lk8pLv0yUMu18v44sLkO5M44TkGPJD9qG09wrvVG2wp
OTVCn1n5pP8P+HRLcgzbUB3OlZVfdFurn6EZwtyL4ZD9kdkQ4EZE/9inKcp3c1h4
xwIDAQAB
-----END PUBLIC KEY-----`,
};

export type PancakeMode = 'prod' | 'test';

export interface PancakeConfig {
  merchantId: string;
  privateKey: string;
  storeId: string;
  productId: string;
  mode: PancakeMode;
}

/**
 * Accept a PEM private key (PKCS#1 / PKCS#8, literal `\n` line breaks or
 * none) or the bare base64 body the merchant console copies (read as
 * PKCS#8), and normalize it to a standard PEM; throw when it does not parse.
 */
export function normalizePrivateKey(raw: string): string {
  const s = raw.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  const b64 = s.replace(/-----(BEGIN|END) (RSA )?PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) {
    throw new CheckoutConfigurationError(
      'WAFFO_PANCAKE_PRIVATE_KEY 不是 PEM 或 base64 格式的 RSA 私钥',
    );
  }
  const label = s.includes('-----BEGIN RSA PRIVATE KEY-----') ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';
  const pem = `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
  try {
    createPrivateKey(pem);
  } catch (error) {
    throw new CheckoutConfigurationError(
      `WAFFO_PANCAKE_PRIVATE_KEY 无法解析为 RSA 私钥：${(error as Error).message}`,
    );
  }
  return pem;
}

/** Checkout configured wrong or not at all: the caller answers 503, not 500. */
export class CheckoutConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckoutConfigurationError';
  }
}

/** Read the Pancake configuration; throw a 503-shaped error when incomplete. */
export function pancakeConfig(env: NodeJS.ProcessEnv = process.env): PancakeConfig {
  const value = (name: string) => env[name]?.trim() ?? '';
  const config = {
    merchantId: value('WAFFO_PANCAKE_MERCHANT_ID'),
    privateKey: value('WAFFO_PANCAKE_PRIVATE_KEY'),
    storeId: value('WAFFO_PANCAKE_STORE_ID'),
    productId: value('WAFFO_PANCAKE_PRODUCT_ID'),
    mode: (value('WAFFO_PANCAKE_MODE') === 'test' ? 'test' : 'prod') as PancakeMode,
  };
  const labels = {
    merchantId: 'MERCHANT_ID',
    privateKey: 'PRIVATE_KEY',
    storeId: 'STORE_ID',
    productId: 'PRODUCT_ID',
  } as const;
  const missing = (Object.keys(labels) as (keyof typeof labels)[])
    .filter((key) => !config[key])
    .map((key) => `WAFFO_PANCAKE_${labels[key]}`);
  if (missing.length) {
    throw new CheckoutConfigurationError(`在线支付还没有配置（缺少 ${missing.join('、')}）`);
  }
  try {
    config.privateKey = normalizePrivateKey(config.privateKey);
  } catch (error) {
    if (error instanceof CheckoutConfigurationError) throw error;
    throw error;
  }
  return config;
}

/** POST a signed request. Pancake deduplicates by the idempotency key. */
export async function pancakePost<T>(
  path: string,
  body: unknown,
  idempotencyKey: string,
  config = pancakeConfig(),
): Promise<T> {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const canonical = `POST\n${path}\n${timestamp}\n${createHash('sha256').update(raw).digest('base64')}`;
  const signature = createSign('RSA-SHA256').update(canonical).sign(config.privateKey, 'base64');
  const response = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-merchant-id': config.merchantId,
      'x-timestamp': timestamp,
      'x-signature': signature,
      'x-idempotency-key': idempotencyKey,
    },
    body: raw,
  });
  const envelope = (await response.json().catch(() => ({}))) as {
    data?: T;
    errors?: { message?: string }[];
  };
  if (!response.ok || envelope.errors?.length) {
    throw new Error(
      `Waffo Pancake 返回错误：${(envelope.errors ?? []).map((e) => e.message).join('；') || response.status}`,
    );
  }
  return envelope.data as T;
}

export function pancakePublicKey(mode: PancakeMode): string {
  return PUBLIC_KEYS[mode];
}

export function verifyPancakeSignature(
  payload: string,
  header: string | null,
  publicKey: string,
  nowMs = Date.now(),
): boolean {
  if (!header) return false;
  let timestamp = '';
  let signature = '';
  for (const pair of header.split(',')) {
    const separator = pair.indexOf('=');
    const key = pair.slice(0, separator < 0 ? pair.length : separator).trim();
    if (key === 't') timestamp = pair.slice(separator + 1).trim();
    else if (key === 'v1') signature = pair.slice(separator + 1).trim();
  }
  if (!timestamp || !signature) return false;
  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(nowMs - sentAt) > TOLERANCE_MS) return false;
  try {
    return createVerify('RSA-SHA256')
      .update(`${timestamp}.${payload}`)
      .verify(publicKey, signature, 'base64');
  } catch {
    return false;
  }
}
