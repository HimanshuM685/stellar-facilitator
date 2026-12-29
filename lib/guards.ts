/**
 * Everything that can stop a payment before it costs us a fee.
 *
 * The facilitator's XLM is the only thing at risk, and only for fees — but on
 * mainnet that is real money, and a relayer that sponsors anything it's handed
 * is a faucet for spam. So every request runs `preflight` before the x402
 * libraries are touched.
 *
 * Two distinct kinds of refusal, kept separate on purpose:
 *   - `reject`  a protocol-level verdict ("this payment is not acceptable").
 *               Returned as a normal x402 VerifyResponse/SettleResponse.
 *   - `http`    an operational refusal (rate limited, signer empty, degraded).
 *               Returned as 429/503 so callers can back off and retry later.
 */

import { facilitatorKeys, spendableXlm } from "./chain";
import { store } from "./coordinator";
import { findAsset, NETWORKS, type AssetDef, type NetworkKey } from "./networks";
import { formatUnits, parseUnits, XLM_DECIMALS } from "./units";

/** Just the shape `readConfig` needs, so a test can hand it a plain object. */
type Env = Record<string, string | undefined>;

/**
 * An environment variable, with blank treated as absent.
 *
 * This matters more than it looks. A `.env` line left as `RATE_LIMIT_IP_PER_MIN=`
 * used to read as `Number("")`, which is `0`, which `hit()` treats as "no limit"
 * — a guard silently switched off by an empty value. `MIN_AMOUNT_BASE_UNITS=`
 * became `BigInt("")`, also `0`, removing the dust floor.
 */
const envValue = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value ? value : undefined;
};

/**
 * Falls back rather than throwing. A bad value should not be able to take
 * /verify, /settle and /health down at import time: one stray character in the
 * deployment's environment would be an outage. The fallback is always the safe
 * side of the limit it replaces.
 */
function envOr<T>(
  env: Env,
  name: string,
  fallback: T,
  parse: (raw: string) => T,
  valid: (value: T) => boolean,
): T {
  const raw = envValue(env, name);
  if (raw === undefined) return fallback;
  try {
    const parsed = parse(raw);
    if (!valid(parsed)) throw new Error("out of range");
    return parsed;
  } catch {
    console.warn(`[guards] ${name}="${raw}" is not usable; falling back to ${fallback}.`);
    return fallback;
  }
}

/**
 * The whole configuration, read from an environment. Takes `env` as an argument
 * so the fallback behaviour above is testable without a subprocess.
 */
export function readConfig(env: Env = process.env) {
  /** A rate limit. 0 is a deliberate "off"; negative is not. */
  const num = (name: string, fallback: number) =>
    envOr(env, name, fallback, Number, (v) => Number.isFinite(v) && v >= 0);
  /** A payment amount in base units. Never negative. */
  const count = (name: string, fallback: bigint) => envOr(env, name, fallback, BigInt, (v) => v >= 0n);
  /** A fee in stroops. @x402/stellar takes these as numbers. */
  const stroops = (name: string, fallback: number, min: number) =>
    envOr(env, name, fallback, Number, (v) => Number.isSafeInteger(v) && v >= min);
  /** An XLM amount, held in stroops. */
  const xlm = (name: string, fallback: string) =>
    envOr(env, name, parseUnits(fallback, XLM_DECIMALS), (raw) => parseUnits(raw, XLM_DECIMALS), (v) => v >= 0n);

  return {
    mainnetEnabled: env.MAINNET_ENABLED === "true",
    // The one header our proxy overwrites with the caller's address.
    clientIpHeader:
      envValue(env, "CLIENT_IP_HEADER") ?? (env.VERCEL ? "x-vercel-forwarded-for" : "x-forwarded-for"),
    // USDC has 7 decimals on Stellar, so the default 100000 is 0.01 USDC.
    minAmountBaseUnits: count("MIN_AMOUNT_BASE_UNITS", 100_000n),
    // Hard ceiling on one settlement's fee. A payment that simulates above it is
    // rejected before anything is broadcast.
    maxSettleFeeStroops: stroops("MAX_SETTLE_FEE_STROOPS", 50_000, 100),
    // What we bid for a place in the ledger, on top of the resource fee. A bid,
    // not a price: the network charges the going rate up to this. The library
    // default is the 100-stroop minimum, which mainnet regularly outbids.
    inclusionFeeStroops: stroops("INCLUSION_FEE_STROOPS", 1_000, 100),
    rateLimit: {
      ip: num("RATE_LIMIT_IP_PER_MIN", 600),
      settlesPerSecond: num("SETTLES_PER_SECOND", 55),
      settlesPerMerchantPerDay: num("SETTLES_PER_MERCHANT_PER_DAY", 1_000),
    },
    // Where a merchant over their daily limit asks for more: an email address or a link.
    adminContact: envValue(env, "ADMIN_CONTACT"),
    // Spendable XLM, so the account reserve is already excluded.
    minSignerBalanceStroops: xlm("MIN_SIGNER_BALANCE_XLM", "1"),
  } as const;
}

export const config = readConfig();

/* ------------------------------------------------------------------ *
 * Rate limiting
 * ------------------------------------------------------------------ */

type Bucket = { count: number; resetAt: number };

const WINDOW_MS = 60_000;
// ponytail: per process, so each instance allows the full per-IP limit. That is
// enough to stop a loop without a database read on every /verify; add a Vercel
// Firewall rule if it has to be exact. The settlement limits below are shared.
const buckets = new Map<string, Bucket>();

/** Returns seconds until reset when the key is over its limit, else null. */
export function hit(key: string, limit: number): number | null {
  if (limit <= 0) return null;
  const now = Date.now();
  const existing = buckets.get(key);

  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    if (buckets.size > 10_000) prune(now);
    return null;
  }
  existing.count += 1;
  return existing.count > limit ? Math.ceil((existing.resetAt - now) / 1000) : null;
}

function prune(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/** Test seam — resets all rate-limit state. */
export function resetRateLimits(): void {
  buckets.clear();
}

/**
 * Client IP for rate-limit bucketing, from the single header the operator trusts
 * (CLIENT_IP_HEADER). Every other header is ignored, because a caller can send
 * any header their proxy does not overwrite and mint a fresh bucket per request.
 */
export function clientIp(headers: Headers, header: string = config.clientIpHeader): string {
  return headers.get(header)?.split(",")[0]!.trim() || "unknown";
}

export class RateLimitedError extends Error {
  constructor(
    readonly reason: "rate_limited" | "daily_limit_reached",
    message: string,
    readonly retryAfter: number,
  ) {
    super(message);
    this.name = "RateLimitedError";
  }
}

const DAY_SECONDS = 86_400;

/**
 * Counts one settlement against the service-wide rate and the merchant's daily
 * allowance, shared by every instance. Call it only once the payment has verified:
 * before that `payTo` is a claim, and anyone could use up someone else's allowance
 * by naming them. Returns how to give the merchant's allowance back.
 */
export async function reserveSettlement(net: NetworkKey, payTo: string): Promise<() => Promise<void>> {
  const shared = store();
  const now = Math.floor(Date.now() / 1000);
  const { settlesPerSecond, settlesPerMerchantPerDay } = config.rateLimit;

  if (settlesPerSecond > 0 && !(await shared.count(`second:${now}`, settlesPerSecond, 60))) {
    throw new RateLimitedError("rate_limited", "The facilitator is at its maximum settlement rate. Nothing was broadcast.", 1);
  }

  const approved = await shared.merchantLimit(payTo);
  if (approved === null && settlesPerMerchantPerDay === 0) return async () => {};
  const limit = approved ?? settlesPerMerchantPerDay;
  const key = `day:${net}:${Math.floor(now / DAY_SECONDS)}:${payTo}`;
  if (!(await shared.count(key, limit, 2 * DAY_SECONDS))) {
    const contact = config.adminContact ? ` at ${config.adminContact}` : "";
    throw new RateLimitedError(
      "daily_limit_reached",
      `This merchant has used its ${limit} free settlements for today (UTC). Nothing was broadcast. ` +
        `Contact the administrator${contact} to be approved for more.`,
      DAY_SECONDS - (now % DAY_SECONDS),
    );
  }
  return () => shared.uncount(key);
}

/** A few seconds old at most, so a burst of settlements shares one RPC read. */
const BALANCE_MS = 5_000;
const balances = new Map<NetworkKey, { at: number; read: Promise<bigint> }>();

function payerBalance(net: NetworkKey): Promise<bigint> {
  const known = balances.get(net);
  if (known && Date.now() - known.at < BALANCE_MS) return known.read;
  const read = (async () => spendableXlm(net, facilitatorKeys().payer))();
  balances.set(net, { at: Date.now(), read });
  read.catch(() => balances.delete(net));
  return read;
}

/* ------------------------------------------------------------------ *
 * Preflight
 * ------------------------------------------------------------------ */

export type PreflightInput = {
  net: NetworkKey;
  phase: "verify" | "settle";
  ip: string;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
};

export type PreflightResult =
  | { kind: "ok"; asset: AssetDef }
  | { kind: "reject"; reason: string; message: string }
  | { kind: "http"; status: 429 | 503; reason: string; message: string; retryAfter?: number };

/**
 * Runs every cheap check, in rising order of cost: string comparisons first,
 * then an in-memory counter, then (settle only) an RPC read.
 */
export async function preflight(input: PreflightInput): Promise<PreflightResult> {
  const net = NETWORKS[input.net];

  if (input.network !== net.caip2) {
    return {
      kind: "reject",
      reason: "unsupported_network",
      message: `This facilitator serves ${net.caip2}, not ${input.network}.`,
    };
  }

  if (input.scheme !== "exact") {
    return {
      kind: "reject",
      reason: "unsupported_scheme",
      message: `Only the "exact" scheme is supported, got "${input.scheme}".`,
    };
  }

  // An asset is matched within one network only, so a mainnet contract presented
  // as a testnet payment (or vice versa) is not allowlisted.
  const asset = findAsset(input.net, input.asset);
  if (!asset) {
    return {
      kind: "reject",
      reason: "unsupported_asset",
      message:
        `${input.asset} is not allowlisted on ${net.name}. ` +
        `Allowed: ${net.assets.map((a) => `${a.symbol} ${a.address}`).join(", ")}.`,
    };
  }

  let amount: bigint;
  try {
    amount = BigInt(input.amount);
  } catch {
    return { kind: "reject", reason: "invalid_amount", message: `Amount "${input.amount}" is not an integer.` };
  }

  // Independent of the floor, which an operator can set to 0: zero or negative
  // is not a payment at all, whatever the configuration says.
  if (amount <= 0n) {
    return { kind: "reject", reason: "invalid_amount", message: `Amount "${input.amount}" is not a positive integer.` };
  }

  if (amount < config.minAmountBaseUnits) {
    const min = formatUnits(config.minAmountBaseUnits, asset.decimals);
    return {
      kind: "reject",
      reason: "amount_below_minimum",
      message: `Minimum sponsored payment is ${min} ${asset.symbol}.`,
    };
  }

  const limited = hit(`ip:${input.ip}`, config.rateLimit.ip);

  if (limited !== null) {
    return {
      kind: "http",
      status: 429,
      reason: "rate_limited",
      message: "Too many requests. Nothing was broadcast.",
      retryAfter: limited,
    };
  }

  // Verification is read-only and spends no XLM, so the remaining checks —
  // all of which are about our ability to pay — only apply to settlement.
  if (input.phase === "verify") return { kind: "ok", asset };

  if (input.net === "mainnet" && !config.mainnetEnabled) {
    return {
      kind: "http",
      status: 503,
      reason: "mainnet_disabled",
      message: "Mainnet settlement is currently disabled on this facilitator. Verification still works.",
      retryAfter: 3600,
    };
  }

  // One RPC read so an empty wallet is a clear 503 rather than a failed broadcast.
  let balance: bigint;
  try {
    balance = await payerBalance(input.net);
  } catch (error) {
    console.error(`[preflight] signer balance unreadable on ${input.net}:`, (error as Error).message);
    return {
      kind: "http",
      status: 503,
      reason: "signer_unavailable",
      message: "The facilitator's signer or RPC is unavailable, so settlement is refused. Nothing was broadcast. See /health.",
      retryAfter: 30,
    };
  }

  if (balance < config.minSignerBalanceStroops) {
    return {
      kind: "http",
      status: 503,
      reason: "signer_balance_low",
      message: `Facilitator XLM balance on ${net.name} is below the operating floor. Nothing was broadcast.`,
      retryAfter: 300,
    };
  }

  return { kind: "ok", asset };
}
