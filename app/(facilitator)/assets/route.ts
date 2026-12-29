import { NextResponse } from "next/server";
import { NETWORK_KEYS, NETWORKS, PAYMENT_EXTRA } from "@/lib/networks";

export const dynamic = "force-dynamic";

/**
 * GET /assets — the copy-paste answer to "what do I put in `accepts`?".
 *
 * `price: "$0.01"` already resolves to USDC in @x402/stellar, so a merchant can
 * skip `asset`, `amount` and `extra` entirely. This is for everyone who would
 * rather be explicit. `pnpm verify-assets` proves these values on-chain.
 */
export async function GET() {
  return NextResponse.json({
    networks: NETWORK_KEYS.map((key) => {
      const net = NETWORKS[key];
      return {
        network: key,
        caip2: net.caip2,
        name: net.name,
        passphrase: net.passphrase,
        explorer: net.explorer,
        assets: net.assets.map((asset) => ({
          symbol: asset.symbol,
          label: asset.label,
          address: asset.address,
          // A G… payTo needs a trustline to this issuer before it can be paid.
          issuer: asset.issuer,
          decimals: asset.decimals,
          // Drop straight into `accepts` alongside scheme/network/payTo/amount.
          extra: PAYMENT_EXTRA,
        })),
      };
    }),
  });
}
