import { NextResponse, type NextRequest } from "next/server";
import { isStatsRange, statsFor, type StatsWindow } from "@/lib/db";
import { NETWORK_KEYS, NETWORKS } from "@/lib/networks";
import { formatUnits, XLM_DECIMALS } from "@/lib/units";

export const dynamic = "force-dynamic";

// USDC is the only asset, so one formatted volume is exact.
const USDC_DECIMALS = 7;

const format = (w: StatsWindow) => ({
  settled: w.settled,
  failed: w.failed,
  onchainTxs: w.onchainTxs,
  volume: formatUnits(BigInt(w.volume), USDC_DECIMALS),
  /** Fees are paid in XLM, so they are not directly comparable to USDC volume. */
  feesSponsoredXlm: formatUnits(BigInt(w.feesSponsoredStroops), XLM_DECIMALS),
  uniquePayers: w.uniquePayers,
  uniqueMerchants: w.uniqueMerchants,
  avgSettleMs: w.avgSettleMs,
});

/**
 * GET /api/stats?range=24h|7d|30d|all — settlement totals per network.
 * `previous` is the equal-length window before `current` (null for "all").
 */
export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("range") ?? "all";
  const range = isStatsRange(raw) ? raw : "all";

  try {
    const networks = await Promise.all(
      NETWORK_KEYS.map(async (key) => {
        const stats = await statsFor(key, range);
        return {
          network: key,
          caip2: NETWORKS[key].caip2,
          name: NETWORKS[key].name,
          range,
          current: format(stats.current),
          previous: stats.previous ? format(stats.previous) : null,
          lastSettledAt: stats.lastSettledAt,
        };
      }),
    );
    return NextResponse.json(
      { range, networks },
      { headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" } },
    );
  } catch (error) {
    console.error("[api/stats]", (error as Error).message);
    return NextResponse.json({ error: "db_unavailable", message: "Could not read stats." }, { status: 503 });
  }
}
