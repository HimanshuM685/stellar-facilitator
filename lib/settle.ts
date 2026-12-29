/**
 * One settlement, start to finish: claim the payment, check it, count it, borrow
 * a source account, submit, and record how it ended.
 *
 * The rule throughout: a merchant hears "paid" once per payment, and never hears
 * "failed" about a payment that may have landed. Everything it talks to is passed
 * in, so the paths that are hard to provoke on a live network can be tested.
 */

import type { SettleResponse } from "@x402/core/types";
import { acquire, digest, newToken, type Store } from "./coordinator";
import type { NetworkKey } from "./networks";
import { safeErrorMessage } from "./redact";

/** What the chain says about a transaction. "missing" means the node has no record of it. */
export type TxOutcome = "success" | "failed" | "missing" | "unknown";

/** Called with the hash of the final signed transaction, before it is sent. Throws to stop it being sent. */
export type OnSigned = (txHash: string, validUntil: number) => Promise<void>;

export type SettleDeps = {
  store: Store;
  sources: string[];
  verify: () => Promise<{ isValid: boolean; invalidReason?: string; invalidMessage?: string; payer?: string }>;
  /** Counts the payment against its limits; throws `RateLimitedError`. Returns how to take it back. */
  reserve: () => Promise<() => Promise<void>>;
  submit: (address: string, onSigned: OnSigned) => Promise<SettleResponse>;
  lookUp: (txHash: string) => Promise<TxOutcome>;
  /** Answer by then, whatever has happened. */
  deadlineMs: number;
  /** Longest wait for a free source account. */
  maxWaitMs: number;
  /**
   * Longest an attempt may take to verify, or to be signed. The library's RPC calls
   * have no timeout of their own. Must be shorter than a lease.
   */
  prepareMs: number;
};

export type Payment = {
  net: NetworkKey;
  network: SettleResponse["network"];
  /** Unique to the payer's authorization. Hashed before it is stored. */
  id: string;
  payer?: string;
  payTo: string;
  asset: string;
  amount: string;
};

/** `sent` is false when nothing reached the network, so there is nothing to log. */
export type Settlement = { result: SettleResponse; sent: boolean };

const MAX_ATTEMPTS = 3;
/** Lets an account whose sequence number a lagging RPC node misreported catch up. */
const REST_AFTER_REFUSAL_SECONDS = 10;

/** Longest to keep watching a transaction that has expired. */
const AFTER_EXPIRY_MS = 10_000;

/** The RPC node answered and did not take the transaction, so another attempt is safe. */
const wasRefused = (reason: string | undefined) => /_submission_(failed|retryable)$/.test(reason ?? "");

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The RPC took too long to answer.")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Bookkeeping after the outcome is known. It must not change the answer, so it cannot throw. */
async function record(what: string, write: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await write();
      return;
    } catch (error) {
      if (attempt === 2) console.error(`[settle] could not ${what}:`, (error as Error).message);
    }
  }
}

export async function runSettlement(deps: SettleDeps, payment: Payment): Promise<Settlement> {
  const { store, sources, lookUp } = deps;
  const { net, network, payer } = payment;
  const deadline = Date.now() + deps.deadlineMs;
  const token = newToken();
  const key = digest(net, payment.id);
  // A retry must be for the same merchant, asset and amount to learn the outcome.
  // Otherwise one payment could be shown to a second merchant as theirs.
  const fingerprint = digest(payment.payTo, payment.asset, payment.amount);

  const failure = (errorReason: string, errorMessage: string, transaction = ""): SettleResponse => ({
    success: false,
    errorReason,
    errorMessage,
    transaction,
    network,
    payer,
  });
  const duplicate = (): Settlement => ({
    result: failure("duplicate_settlement", "This authorization is already being settled, or was just settled. Nothing was broadcast."),
    sent: false,
  });
  const unconfirmed = (txHash: string) =>
    failure(
      "settlement_unconfirmed",
      "The transaction was broadcast but is not confirmed yet. Send the same payment again to learn the result.",
      txHash,
    );
  const failedOnChain = (txHash: string) =>
    failure("settle_exact_stellar_transaction_failed", "The transaction was included in a ledger and failed.", txHash);

  let claim = await store.claim(key, fingerprint, token);
  if (claim.state === "unconfirmed") {
    const { txHash, expired } = claim;
    const outcome = await lookUp(txHash);
    if (outcome === "success") {
      if (!(await store.resolve(key, txHash, "done"))) return duplicate();
      return { result: { success: true, transaction: txHash, network, payer }, sent: true };
    }
    if (outcome === "failed") {
      await store.resolve(key, txHash, null);
      return { result: failedOnChain(txHash), sent: true };
    }
    // Only once it can no longer land is it safe to forget it and start again.
    if (outcome !== "missing" || !expired) return { result: unconfirmed(txHash), sent: true };
    await store.resolve(key, txHash, null);
    claim = await store.claim(key, fingerprint, token);
  }
  if (claim.state !== "new") return duplicate();

  let giveBack: (() => Promise<void>) | undefined;
  let keep: "done" | "unconfirmed" | null = null;
  let charged = false;
  try {
    // Checked before leasing, so a payment that was never valid cannot occupy a
    // source account. It is not logged either: nobody paid anything.
    const verified = await within(deps.prepareMs, deps.verify());
    if (!verified.isValid) {
      return {
        result: { ...failure(verified.invalidReason ?? "verification_failed", verified.invalidMessage ?? ""), payer: verified.payer },
        sent: false,
      };
    }
    giveBack = await deps.reserve();

    for (let attempt = 1; ; attempt += 1) {
      const address = await acquire(store, net, sources, token, Math.min(deps.maxWaitMs, deadline - Date.now()));
      let txHash = "";
      let abandoned = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let giveUp = () => {};
      const late = new Promise<null>((resolve) => (giveUp = () => resolve(null)));
      const giveUpAt = (time: number) => {
        clearTimeout(timer);
        timer = setTimeout(giveUp, Math.max(0, Math.min(time, deadline) - Date.now()));
      };
      giveUpAt(Date.now() + deps.prepareMs);
      const onSigned: OnSigned = async (hash, validUntil) => {
        const ours = !abandoned && (await store.markSent(key, net, address, token, hash, validUntil));
        if (!ours || abandoned) throw new Error("The settlement was given up before it was sent.");
        txHash = hash;
        giveUpAt(validUntil * 1000 + AFTER_EXPIRY_MS);
      };

      const submitted = deps.submit(address, onSigned).catch((error: unknown) => {
        console.error("[settle] submit threw:", safeErrorMessage(error));
        return null;
      });
      const result = await Promise.race([submitted, late]).finally(() => clearTimeout(timer));
      abandoned = true;

      if (result?.success) {
        keep = "done";
        charged = true;
        await record("release the source account", () => store.release(net, address, token, 0));
        return { result, sent: true };
      }

      if (!txHash || wasRefused(result?.errorReason)) {
        const rest = txHash ? REST_AFTER_REFUSAL_SECONDS : 0;
        await record("release the source account", () => store.release(net, address, token, rest));
        // Either the node refused it or an RPC call failed first. Both are safe to repeat.
        const transient = txHash || !result || result.errorReason === "unexpected_settle_error";
        if (transient && attempt < MAX_ATTEMPTS && Date.now() < deadline) continue;
        return { result: result ?? failure("settle_timeout", "The settlement could not be prepared in time. Nothing was broadcast."), sent: false };
      }

      // Sent, and not seen to succeed. Ask the chain before telling anyone it failed.
      charged = true;
      const outcome = await lookUp(txHash);
      if (outcome === "success" || outcome === "failed") {
        keep = outcome === "success" ? "done" : null;
        await record("release the source account", () => store.release(net, address, token, 0));
        return {
          result: outcome === "success" ? { success: true, transaction: txHash, network, payer: verified.payer } : failedOnChain(txHash),
          sent: true,
        };
      }
      // The account stays leased: its next sequence number depends on whether this lands.
      keep = "unconfirmed";
      return { result: unconfirmed(txHash), sent: true };
    }
  } finally {
    const status = keep;
    await record("store the outcome", () => store.finish(key, token, status));
    if (giveBack && !charged) await record("give the reservation back", giveBack);
  }
}

