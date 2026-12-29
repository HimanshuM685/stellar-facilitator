import { NextResponse } from "next/server";
import { facilitatorKeys, rpcFor, spendableXlm, xlmBalance, type FacilitatorKeys } from "@/lib/chain";
import { store, storeProblem } from "@/lib/coordinator";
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
  /** Settlements that can run at the same time, and how many more could start now. */
  parallelSettles?: number;
  freeNow?: number;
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
    if ((await xlmBalance(net, keys.payer)) === null) {
      return { ...base, status: "degraded", ledger: sequence, detail: "The signer account does not exist on this network. Fund it with XLM." };
    }

    const [spendable, capacity] = await Promise.all([
      spendableXlm(net, keys.payer),
      store().capacity(net, keys.sources).catch(() => null),
    ]);
    const problem =
      spendable < config.minSignerBalanceStroops
        ? "Signer XLM balance is below the operating floor."
        : capacity === null
          ? "The settlement database is unreachable, so /settle is paused."
          : capacity.total === 0
            ? "No channel account exists on this network. Run pnpm setup-channels."
            : net === "mainnet" && !process.env.RPC_URL_MAINNET
              ? "RPC_URL_MAINNET is not set, so mainnet uses a public RPC that cannot carry production traffic."
              : undefined;
    return {
      ...base,
      status: problem ? "degraded" : "ok",
      detail: problem,
      ledger: sequence,
      spendableXlm: formatUnits(spendable, XLM_DECIMALS),
      parallelSettles: capacity?.total,
      freeNow: capacity?.free,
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
  const problem = storeProblem();
  if (problem) return { body: { status: "degraded", signer: keys.payer, detail: problem, networks: [] }, status: 503 };

  const [networks, db] = await Promise.all([
    Promise.all(NETWORK_KEYS.map((net) => networkHealth(net, keys))),
    dbHealthy(),
  ]);

  const degraded = networks.some((n) => n.status === "degraded");
  return {
    body: { status: degraded ? "degraded" : "ok", signer: keys.payer, db: db ? "ok" : process.env.DATABASE_URL ? "unreachable" : "not configured", networks },
    status: degraded ? 503 : 200,
  };
}

const CACHE_MS = 10_000;
let cached: { at: number; health: ReturnType<typeof readHealth> } | undefined;

/**
 * GET /health — operational state per network. Safe to expose publicly: it
 * reveals the signer address (which is on-chain anyway) and balances, never a key.
 * Callers share one read per 10 seconds, here and at Vercel's edge, so polling cannot use up the RPC quota
 * that /settle depends on.
 */
export async function GET() {
  if (!cached || Date.now() - cached.at > CACHE_MS) cached = { at: Date.now(), health: readHealth() };
  const { body, status } = await cached.health;
  return NextResponse.json(body, { status, headers: { "Cache-Control": "public, s-maxage=10" } });
}
