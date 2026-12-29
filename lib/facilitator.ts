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
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { x402Facilitator } from "@x402/core/facilitator";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedKind,
  SupportedResponse,
} from "@x402/core/types";
import type { FacilitatorStellarSigner } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { background, recordSettle } from "./bazaar";
import { facilitatorKeys, readAuthorization, rpcConfigFor, rpcFor, signerFor } from "./chain";
import { digest, store, sweep } from "./coordinator";
import { logPayment } from "./db";
import { config, reserveSettlement } from "./guards";
import { findAsset, NETWORK_KEYS, NETWORKS, networkByCaip2, type NetworkKey } from "./networks";
import { runSettlement, type OnSigned, type TxOutcome } from "./settle";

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

/** The source account leased for the settlement running now, and who to tell when it is signed. */
const current = new AsyncLocalStorage<{ address: string; onSigned: OnSigned }>();

/**
 * Reports the hash of what it signs before the library can send it. SettleResponse
 * carries the hash only once an RPC node has answered, which is too late if this
 * process dies, or if the answer to sending is lost.
 */
function reporting(net: NetworkKey, signer: FacilitatorStellarSigner): FacilitatorStellarSigner {
  return {
    ...signer,
    signTransaction: async (xdr, options) => {
      const signed = await signer.signTransaction(xdr, options);
      const context = current.getStore();
      if (!signed.error && context) {
        const tx = TransactionBuilder.fromXdr(signed.signedTxXdr, NETWORKS[net].passphrase);
        const { timeBounds } = "innerTransaction" in tx ? tx.innerTransaction : tx;
        await context.onSigned(Buffer.from(tx.hash()).toString("hex"), Number(timeBounds!.maxTime));
      }
      return signed;
    },
  };
}

function build(net: NetworkKey): x402Facilitator {
  // Advertise the Bazaar discovery extension in /supported; the catalog itself is lib/bazaar.ts.
  const facilitator = new x402Facilitator().registerExtension({ key: "bazaar" });
  const keys = facilitatorKeys();
  // With channel accounts, they lend their sequence numbers and the main account
  // pays through a fee bump, so only one address needs topping up. The fee bump is
  // then the last signature, and its hash is the one that is submitted.
  const bumped = !keys.sources.includes(keys.payer);
  const signerOf = (address: string) => signerFor(net, address);

  return facilitator.register(
    NETWORKS[net].caip2,
    new ExactStellarScheme(
      keys.sources.map((address) => (bumped ? signerOf(address) : reporting(net, signerOf(address)))),
      {
        rpcConfig: rpcConfigFor(net),
        maxTransactionFeeStroops: config.maxSettleFeeStroops,
        inclusionFeeStroops: config.inclusionFeeStroops,
        // Not the default round-robin: that ignores whether an account already
        // has a transaction in flight.
        selectSigner: (addresses) => current.getStore()?.address ?? addresses[0]!,
        feeBumpSigner: bumped ? reporting(net, signerOf(keys.payer)) : undefined,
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
/** Usually under two seconds. Shorter than the 60-second lease on the source account. */
const PREPARE_MS = 20_000;
/**
 * Always answer within this. Vercel ends a function at 300 seconds, and a merchant
 * may allow a payment that long, so the wait is ours to cut short.
 */
const SETTLE_DEADLINE_MS = 240_000;

async function lookUp(net: NetworkKey, txHash: string): Promise<TxOutcome> {
  let outcome: TxOutcome = "unknown";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      const { status } = await rpcFor(net).getTransaction(txHash);
      if (status === "SUCCESS") return "success";
      if (status === "FAILED") return "failed";
      outcome = "missing";
    } catch {
      // The RPC node may be back on the next attempt.
      outcome = "unknown";
    }
  }
  return outcome;
}

/**
 * Settles a payment on a source account nothing else is using. Throws
 * `SettleBusyError` when none frees up in time, `RateLimitedError` when a limit is
 * reached, and `StoreUnavailableError` or a database error when the shared state
 * cannot be read. Nothing has been broadcast in any of those cases.
 */
export async function settlePayment(
  net: NetworkKey,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<SettleResponse> {
  const started = Date.now();
  const auth = readAuthorization(net, payload);
  const { result, sent } = await runSettlement(
    {
      store: store(),
      sources: facilitatorKeys().sources,
      verify: () => facilitatorFor(net).verify(payload, requirements),
      reserve: () => reserveSettlement(net, requirements.payTo),
      submit: (address, onSigned) =>
        current.run({ address, onSigned }, () => facilitatorFor(net).settle(payload, requirements)),
      lookUp: (txHash) => lookUp(net, txHash),
      deadlineMs: SETTLE_DEADLINE_MS,
      maxWaitMs: MAX_QUEUE_WAIT_MS,
      prepareMs: PREPARE_MS,
    },
    {
      net,
      network: NETWORKS[net].caip2,
      id: auth ? `${auth.payer}:${auth.nonce}` : digest(JSON.stringify(payload.payload)),
      payer: auth?.payer,
      payTo: requirements.payTo,
      asset: requirements.asset,
      amount: requirements.amount,
    },
  );
  const latency = Date.now() - started;

  // After the response, so the log and the Bazaar never hold up a merchant.
  background(async () => {
    const fee = sent && result.transaction ? await feeCharged(net, result.transaction) : null;
    console.log(
      JSON.stringify({
        event: "settle",
        network: net,
        ok: result.success,
        reason: result.errorReason ?? null,
        payTo: requirements.payTo,
        tx: result.transaction || null,
        feeStroops: fee,
        ms: latency,
      }),
    );
    if (sent) {
      await logPayment(net, {
        kind: "settle",
        ok: result.success,
        error_reason: result.errorReason ?? null,
        payer: result.payer ?? null,
        tx_hash: result.transaction || null,
        latency_ms: latency,
        fee_stroops: fee,
        ...describe(payload, requirements, net),
      });
    }
    // A settled payment catalogs the paid endpoint in the Bazaar.
    if (result.success) await recordSettle(payload, requirements);
    if (Math.random() < 0.01) await sweep().catch((error) => console.error("[settle] sweep failed:", (error as Error).message));
  });
  return result;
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
