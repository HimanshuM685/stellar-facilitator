/**
 * One x402Facilitator per network, since each has its own RPC endpoint.
 *
 * All verification and settlement logic lives in @x402/stellar: transaction
 * structure, authorization entries and their expiry, simulation, transfer
 * events, rebuilding the transaction and polling for the result. None of it is
 * reimplemented here; this file wires it to our keys, decides which source
 * account each settlement uses, and logs the outcome.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { x402Facilitator } from "@x402/core/facilitator";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedKind,
  SupportedResponse,
} from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { background, recordSettle } from "./bazaar";
import { facilitatorKeys, readAuthorization, rpcConfigFor, rpcFor, signerFor } from "./chain";
import { logPayment } from "./db";
import { config, limitParties } from "./guards";
import { findAsset, NETWORK_KEYS, NETWORKS, networkByCaip2, type NetworkKey } from "./networks";
import { InFlight, SignerPool } from "./settle-queue";

/** Origin and path only: the log is public, and a query string can hold personal data. */
export function publicResource(raw: unknown): string | null {
  try {
    const url = new URL(String(raw));
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

/** Shared fields pulled out of a payload for the log, minus anything replayable. */
function describe(payload: PaymentPayload, requirements: PaymentRequirements, net: NetworkKey) {
  return {
    network: requirements.network,
    scheme: requirements.scheme,
    asset: requirements.asset,
    asset_symbol: findAsset(net, requirements.asset)?.symbol ?? null,
    pay_to: requirements.payTo,
    amount: requirements.amount,
    resource: publicResource(payload.resource?.url),
  };
}

/**
 * The fee actually charged, in stroops, for the public log. SettleResponse does
 * not carry it. A failed transaction is charged too. Null if it cannot be read.
 */
async function feeCharged(net: NetworkKey, txHash: string): Promise<string | null> {
  try {
    const tx = await rpcFor(net).getTransaction(txHash);
    return "resultXdr" in tx ? tx.resultXdr.feeCharged.toString() : null;
  } catch {
    return null;
  }
}

/** The source account `settlePayment` leased for the settlement running now. */
const leased = new AsyncLocalStorage<string>();

function build(net: NetworkKey): x402Facilitator {
  // Advertise the Bazaar discovery extension in /supported; the catalog itself is lib/bazaar.ts.
  const facilitator = new x402Facilitator().registerExtension({ key: "bazaar" });
  const keys = facilitatorKeys();

  return facilitator.register(
    NETWORKS[net].caip2,
    new ExactStellarScheme(
      keys.sources.map((address) => signerFor(net, address)),
      {
        rpcConfig: rpcConfigFor(net),
        maxTransactionFeeStroops: config.maxSettleFeeStroops,
        inclusionFeeStroops: config.inclusionFeeStroops,
        // Not the default round-robin: that ignores whether an account already
        // has a transaction in flight.
        selectSigner: (addresses) => leased.getStore() ?? addresses[0]!,
        // With channel accounts, they lend their sequence numbers and the main
        // key pays through a fee bump, so only one address needs topping up.
        feeBumpSigner: keys.sources.includes(keys.payer) ? undefined : signerFor(net, keys.payer),
      },
    ),
  );

}

const instances = new Map<NetworkKey, x402Facilitator>();

export function facilitatorFor(net: NetworkKey): x402Facilitator {
  let instance = instances.get(net);
  if (!instance) {
    instance = build(net);
    instances.set(net, instance);
  }
  return instance;
}

/** Long enough for a few settlements ahead of us, short enough that the authorization is still valid. */
const MAX_QUEUE_WAIT_MS = 20_000;
/** How long a settled nonce is remembered here; after that the chain itself refuses it. */
const SETTLED_HOLD_MS = 60_000;

const pools = new Map<NetworkKey, SignerPool>();
const inFlight = new InFlight(SETTLED_HOLD_MS);

/**
 * What became of a transaction that was sent but not seen to confirm. "unknown"
 * means it may still have landed, or may yet.
 */
async function lookUp(net: NetworkKey, txHash: string): Promise<"success" | "failed" | "unknown"> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      const { status } = await rpcFor(net).getTransaction(txHash);
      if (status === "SUCCESS") return "success";
      if (status === "FAILED") return "failed";
    } catch {
      // The RPC node may be back on the next attempt.
    }
  }
  return "unknown";
}

/**
 * Settles a payment on a source account nothing else is using. Throws
 * `SettleBusyError` when none frees up in time, and `RateLimitedError` when the
 * payer or merchant is over their limit.
 */
export async function settlePayment(
  net: NetworkKey,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<SettleResponse> {
  const network = NETWORKS[net].caip2;
  const auth = readAuthorization(net, payload);
  const key = auth && `${net}:${auth.payer}:${auth.nonce}`;
  if (key && !inFlight.claim(key)) {
    return {
      success: false,
      errorReason: "duplicate_settlement",
      errorMessage: "This authorization is already being settled, or was just settled. Nothing was broadcast.",
      transaction: "",
      network,
      payer: auth.payer,
    };
  }

  let hold = false;
  try {
    // Checked before leasing, so a payment that was never valid cannot occupy a
    // source account. It is not logged either: nobody paid anything.
    const verified = await facilitatorFor(net).verify(payload, requirements);
    if (!verified.isValid) {
      return {
        success: false,
        errorReason: verified.invalidReason ?? "verification_failed",
        errorMessage: verified.invalidMessage,
        transaction: "",
        network,
        payer: verified.payer,
      };
    }
    limitParties(verified.payer, requirements.payTo);

    let pool = pools.get(net);
    if (!pool) {
      pool = new SignerPool(facilitatorKeys().sources, MAX_QUEUE_WAIT_MS);
      pools.set(net, pool);
    }
    let started = 0;
    let result = await pool.run((address) => {
      started = Date.now();
      return leased.run(address, () => facilitatorFor(net).settle(payload, requirements));
    });
    const latency = Date.now() - started;

    // Sent but not confirmed: ask the chain before telling anyone it failed.
    if (!result.success && result.transaction) {
      const outcome = await lookUp(net, result.transaction);
      if (outcome === "success") {
        result = { success: true, transaction: result.transaction, network, payer: result.payer };
      } else if (outcome === "unknown") {
        result = {
          ...result,
          errorReason: "settlement_unconfirmed",
          errorMessage: "The transaction was broadcast but not confirmed. Check its hash before retrying.",
        };
        hold = true;
      }
    }
    hold ||= result.success;

    // After the response, so a slow database holds up neither the merchant nor
    // the source account.
    const settled = result;
    background(async () => {
      await logPayment(net, {
        kind: "settle",
        ok: settled.success,
        error_reason: settled.errorReason ?? null,
        payer: settled.payer ?? null,
        tx_hash: settled.transaction || null,
        latency_ms: latency,
        fee_stroops: settled.transaction ? await feeCharged(net, settled.transaction) : null,
        ...describe(payload, requirements, net),
      });
      // A settled payment catalogs the paid endpoint in the Bazaar.
      if (settled.success) await recordSettle(payload, requirements);
    });
    return result;
  } finally {
    if (key) inFlight.release(key, hold);
  }
}

/** Maps a CAIP-2 identifier off the wire to the network that serves it. */
export function networkKeyForCaip2(caip2: unknown): NetworkKey | undefined {
  return typeof caip2 === "string" ? networkByCaip2(caip2)?.key : undefined;
}

/**
 * The merged `/supported` body: every network we settle, from one URL, since the network
 * travels inside the payload rather than in the endpoint.
 */
export function supported(): SupportedResponse {
  const kinds: SupportedKind[] = [];
  const signers: Record<string, string[]> = {};
  const extensions = new Set<string>();

  for (const net of NETWORK_KEYS) {
    // Advertising a network we refuse to settle would have merchants serve unpaid work.
    if (net === "mainnet" && !config.mainnetEnabled) continue;
    const result = facilitatorFor(net).getSupported();
    // Re-stating `network` from the registry keeps it the CAIP-2 literal type
    // rather than the loose `string` the library declares.
    kinds.push(...result.kinds.map((kind) => ({ ...kind, network: NETWORKS[net].caip2 })));

    // @x402/core keys signers by CAIP family ("stellar:*"), while the spec
    // describes them as CAIP-2 keyed. Publish both so a client looking up either
    // the family or the concrete network finds the address that pays the fee.
    for (const [key, addresses] of Object.entries(result.signers)) {
      signers[key] = [...new Set([...(signers[key] ?? []), ...addresses])];
      const concrete = NETWORKS[net].caip2;
      signers[concrete] = [...new Set([...(signers[concrete] ?? []), ...addresses])];
    }

    for (const extension of result.extensions) extensions.add(extension);
  }

  return { kinds, extensions: [...extensions], signers };
}
