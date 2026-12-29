import { NextResponse } from "next/server";
import { facilitatorKeys, rpcFor, spendableXlm, xlmBalance, type FacilitatorKeys } from "@/lib/chain";
import { dbHealthy } from "@/lib/db";
import { config } from "@/lib/guards";
import { NETWORK_KEYS, NETWORKS, type NetworkKey } from "@/lib/networks";
import { safeErrorMessage } from "@/lib/redact";
import { formatUnits, XLM_DECIMALS } from "@/lib/units";

export const dynamic = "force-dynamic";

type NetworkHealth = {
  network: NetworkKey;
  caip2: string;
  status: "ok" | "degraded" | "disabled";
  detail?: string;
  ledger?: number;
  /** XLM the fee payer can spend; its account reserve is already excluded. */
  spendableXlm?: string;
  /** Settlements that can run at the same time. */
  parallelSettles?: number;
  /** At the configured fee ceiling, so the real number is higher. */
  minSettlesLeft?: number;
};

async function networkHealth(net: NetworkKey, keys: FacilitatorKeys): Promise<NetworkHealth> {
  const base = { network: net, caip2: NETWORKS[net].caip2 } as const;

  if (net === "mainnet" && !config.mainnetEnabled) {
    return { ...base, status: "disabled", detail: "MAINNET_ENABLED is not true; /verify still works." };
  }

  try {
    const { sequence } = await rpcFor(net).getLatestLedger();
    // An account that was never funded does not exist, which is the usual state
    // of a new deployment, and of every Testnet account after a reset.
    const existing = await Promise.all([keys.payer, ...keys.sources].map((a) => xlmBalance(net, a)));
    if (existing[0] === null) {
      return { ...base, status: "degraded", ledger: sequence, detail: "The signer account does not exist on this network. Fund it with XLM." };
    }
    if (existing.includes(null)) {
      return { ...base, status: "degraded", ledger: sequence, detail: "At least one channel account does not exist on this network. Fund it with XLM." };
    }

    const spendable = await spendableXlm(net, keys.payer);
    const low = spendable < config.minSignerBalanceStroops;
    return {
      ...base,
      status: low ? "degraded" : "ok",
      detail: low ? "Signer XLM balance is below the operating floor." : undefined,
      ledger: sequence,
      spendableXlm: formatUnits(spendable, XLM_DECIMALS),
      parallelSettles: keys.sources.length,
      minSettlesLeft: Number(spendable / BigInt(config.maxSettleFeeStroops)),
    };
  } catch (error) {
    return { ...base, status: "degraded", detail: `RPC unreachable: ${safeErrorMessage(error, 160)}` };
  }
}

async function readHealth(): Promise<{ body: object; status: number }> {
  let keys: FacilitatorKeys;
  try {
    keys = facilitatorKeys();
  } catch (error) {
    return { body: { status: "degraded", detail: (error as Error).message, networks: [] }, status: 503 };
  }

  const [networks, db] = await Promise.all([
    Promise.all(NETWORK_KEYS.map((net) => networkHealth(net, keys))),
    dbHealthy(),
  ]);

  // The database only holds the public log; settlement works without it.
  const degraded = networks.some((n) => n.status === "degraded");
  return {
    body: { status: degraded ? "degraded" : "ok", signer: keys.payer, db: db ? "ok" : "unreachable", networks },
    status: degraded ? 503 : 200,
  };
}

const CACHE_MS = 10_000;
let cached: { at: number; health: ReturnType<typeof readHealth> } | undefined;

/**
 * GET /health — operational state per network. Safe to expose publicly: it
 * reveals the signer address (which is on-chain anyway) and balances, never a key.
 * Callers share one read per 10 seconds, so polling cannot use up the RPC quota
 * that /settle depends on.
 */
export async function GET() {
  if (!cached || Date.now() - cached.at > CACHE_MS) cached = { at: Date.now(), health: readHealth() };
  const { body, status } = await cached.health;
  return NextResponse.json(body, { status });
}
