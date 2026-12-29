import { NextResponse, type NextRequest } from "next/server";
import { settlePayment } from "@/lib/facilitator";
import { parseFacilitatorRequest, preflightResponse, errorResponse } from "@/lib/facilitator-http";
import { preflight } from "@/lib/guards";
import { safeErrorMessage } from "@/lib/redact";
import { NETWORKS } from "@/lib/networks";
import { SettleBusyError, StoreUnavailableError } from "@/lib/coordinator";

export const dynamic = "force-dynamic";
// The Vercel default, and its maximum on Hobby. `settlePayment` always answers by 240s.
export const maxDuration = 300;

/**
 * POST /settle — submits the payer's signed authorization on-chain and pays the
 * XLM fee. The payer's funds move directly to `payTo`; this service never holds
 * them and can only submit the authorization or decline to.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseFacilitatorRequest(request);
  if ("error" in parsed) return parsed.error;
  const { net, payload, requirements, ip } = parsed;

  const gate = await preflight({
    net,
    phase: "settle",
    ip,
    scheme: requirements.scheme,
    network: requirements.network,
    asset: requirements.asset,
    amount: requirements.amount,
  });

  if (gate.kind !== "ok") {
    return preflightResponse(gate, (reason, message) =>
      NextResponse.json({
        success: false,
        errorReason: reason,
        errorMessage: message,
        transaction: "",
        network: NETWORKS[net].caip2,
      }),
    );
  }

  try {
    const result = await settlePayment(net, payload, requirements);
    // Library messages can carry raw RPC text.
    return NextResponse.json(result.errorMessage ? { ...result, errorMessage: safeErrorMessage(result.errorMessage) } : result);
  } catch (error) {
    if (error instanceof SettleBusyError) {
      return NextResponse.json(
        { error: "settle_busy", message: "Too many settlements in progress. Nothing was broadcast; retry the same payment." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    if (error instanceof StoreUnavailableError) {
      console.error("[settle] shared state unavailable:", safeErrorMessage(error));
      return NextResponse.json(
        { error: "store_unavailable", message: "Settlement is paused because its database is unavailable. Nothing was broadcast; retry the same payment." },
        { status: 503, headers: { "Retry-After": "30" } },
      );
    }
    return errorResponse("settle", error, (reason, message) =>
      NextResponse.json(
        { success: false, errorReason: reason, errorMessage: message, transaction: "", network: NETWORKS[net].caip2 },
        { status: 500 },
      ),
    );
  }
}
