/**
 * One x402Facilitator per network, since each has its own RPC endpoint.
 *
 * All verification and settlement logic lives in @x402/stellar: transaction
 * structure, authorization entries and their expiry, simulation, transfer
 * events, rebuilding the transaction and polling for the result. None of it is
 * reimplemented here; this file wires it to our keys, decides which source
 * account each settlement uses, and hangs logging off the lifecycle hooks.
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
import { recordSettle } from "./bazaar";
import { facilitatorKeys, readAuthorization, rpcFor, signerFor } from "./chain";
import { logPayment } from "./db";
import { config } from "./guards";
import { findAsset, NETWORK_KEYS, NETWORKS, networkByCaip2, type NetworkKey } from "./networks";
import { safeErrorMessage } from "./redact";
import { InFlight, SignerPool } from "./settle-queue";

/** Shared fields pulled out of a payload for the log, minus anything replayable. */
function describe(payload: PaymentPayload, requirements: PaymentRequirements, net: NetworkKey) {
  return {
    network: requirements.network,
    scheme: requirements.scheme,
    asset: requirements.asset,
    asset_symbol: findAsset(net, requirements.asset)?.symbol ?? null,
    pay_to: requirements.payTo,
    amount: requirements.amount,
    resource: payload.resource?.url ?? null,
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

  facilitator.register(
    NETWORKS[net].caip2,
    new ExactStellarScheme(
      keys.sources.map((address) => signerFor(net, address)),
      {
        rpcConfig: { url: NETWORKS[net].rpc, horizonUrl: NETWORKS[net].horizon },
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

  const started = new WeakMap<object, number>();
  const elapsed = (key: object) => {
    const at = started.get(key);
    return at === undefined ? null : Date.now() - at;
  };

  // Only settlements are logged. Verification spends nothing and moves no
  // money, so it would only add noise to the public log.
  return facilitator
    .onBeforeSettle(async (ctx) => {
      started.set(ctx.paymentPayload, Date.now());
    })
    .onAfterSettle(async ({ paymentPayload, requirements, result }) => {
      // Measured before the fee lookup below, so it is the settle itself.
      const latency = elapsed(paymentPayload);
      await logPayment(net, {
        kind: "settle",
        ok: result.success,
        error_reason: result.errorReason ?? null,
        payer: result.payer ?? null,
        tx_hash: result.transaction || null,
        latency_ms: latency,
        fee_stroops: result.transaction ? await feeCharged(net, result.transaction) : null,
        ...describe(paymentPayload, requirements, net),
      });
      // A real settled payment lists the paid endpoint in the Bazaar (once verified).
      if (result.success) await recordSettle(paymentPayload, requirements);
    })
    .onSettleFailure(async ({ paymentPayload, requirements, error }) => {
      await logPayment(net, {
        kind: "settle",
        ok: false,
        // Redacted: this row is served publicly by /api/logs.
        error_reason: safeErrorMessage(error),
        payer: readAuthorization(net, paymentPayload)?.payer ?? null,
        tx_hash: null,
        latency_ms: elapsed(paymentPayload),
        fee_stroops: null,
        ...describe(paymentPayload, requirements, net),
      });
    });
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
 * Settles a payment on a source account nothing else is using. Throws
 * `SettleBusyError` when none frees up in time.
 */
export async function settlePayment(
  net: NetworkKey,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<SettleResponse> {
  const auth = readAuthorization(net, payload);
  const key = auth && `${net}:${auth.payer}:${auth.nonce}`;
  if (key && !inFlight.claim(key)) {
    return {
      success: false,
      errorReason: "duplicate_settlement",
      errorMessage: "This authorization is already being settled, or was just settled. Nothing was broadcast.",
      transaction: "",
      network: NETWORKS[net].caip2,
      payer: auth.payer,
    };
  }

  let settled = false;
  try {
    let pool = pools.get(net);
    if (!pool) {
      pool = new SignerPool(facilitatorKeys().sources, MAX_QUEUE_WAIT_MS);
      pools.set(net, pool);
    }
    const result = await pool.run((address) =>
      leased.run(address, () => facilitatorFor(net).settle(payload, requirements)),
    );
    settled = result.success;
    return result;
  } finally {
    if (key) inFlight.release(key, settled);
  }
}

/** Maps a CAIP-2 identifier off the wire to the network that serves it. */
export function networkKeyForCaip2(caip2: unknown): NetworkKey | undefined {
  return typeof caip2 === "string" ? networkByCaip2(caip2)?.key : undefined;
}

/**
 * The merged `/supported` body: both networks from one URL, since the network
 * travels inside the payload rather than in the endpoint.
 */
export function supported(): SupportedResponse {
  const kinds: SupportedKind[] = [];
  const signers: Record<string, string[]> = {};
  const extensions = new Set<string>();

  for (const net of NETWORK_KEYS) {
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
