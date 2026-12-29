"use client";

/**
 * Browser version of `pnpm smoke`: Freighter signs a Soroban authorization with
 * the same @x402/stellar client an agent uses, and the payload is posted straight
 * to this facilitator's /verify and /settle.
 *
 * The wallet signs an authorization entry, never a transaction. So the payer
 * needs USDC to spend, and the panel proves the fee was ours by showing that the
 * payer's XLM did not move.
 */

import { useCallback, useEffect, useState } from "react";
import { isConnected, requestAccess, signAuthEntry } from "@stellar/freighter-api";
import { x402Client } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { AnimatePresence, motion } from "motion/react";
import { isStellarAddress, tokenBalance, xlmBalance } from "@/lib/chain";
import { explorerTxUrl, PAYMENT_EXTRA } from "@/lib/networks";
import { formatUnits, parseUnits, XLM_DECIMALS } from "@/lib/units";
import { EASE } from "./motion";
import { useNetwork } from "./network-provider";

// One entrance for everything that appears in the results panel.
const appear = {
  initial: { opacity: 0, y: 10, filter: "blur(4px)" },
  animate: { opacity: 1, y: 0, filter: "blur(0px)" },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.5, ease: EASE },
} as const;
const panel = {
  hidden: { opacity: 0, y: 18, filter: "blur(6px)" },
  show: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: 0.7, ease: EASE } },
};

/** Null means the account does not exist yet (xlm) or has no USDC trustline (token). */
type Balances = { xlm: bigint | null; token: bigint | null };
type Step = { label: string; status: number | null; ms: number; body: unknown };

const field = "field";
const button = "btn btn-ghost";

export function TestPayment() {
  const { key, net } = useNetwork();

  const [account, setAccount] = useState<string | null>(null);
  const [assetAddress, setAssetAddress] = useState(net.assets[0]?.address ?? "");
  const [amount, setAmount] = useState("0.01");
  const [payTo, setPayTo] = useState("");
  const [balances, setBalances] = useState<Balances | null>(null);
  const [before, setBefore] = useState<Balances | null>(null);
  const [payload, setPayload] = useState<{ payment: PaymentPayload; requirements: PaymentRequirements } | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const asset = net.assets.find((a) => a.address === assetAddress) ?? net.assets[0];

  // Switching network invalidates the asset choice and any signed payload.
  useEffect(() => {
    setAssetAddress(net.assets[0]?.address ?? "");
    setPayload(null);
    setSteps([]);
    setBefore(null);
  }, [net]);

  const refresh = useCallback(async () => {
    if (!account || !asset) return null;
    const [xlm, token] = await Promise.all([xlmBalance(key, account), tokenBalance(key, asset, account)]);
    const next = { xlm, token };
    setBalances(next);
    return next;
  }, [account, asset, key]);

  useEffect(() => {
    refresh().catch(() => setBalances(null));
  }, [refresh]);

  const run = async (label: string, task: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await task();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("connect", async () => {
      if (!(await isConnected()).isConnected) {
        throw new Error("Freighter not found. Install the browser extension from freighter.app, then reload.");
      }
      const { address, error: refused } = await requestAccess();
      if (refused || !address) throw new Error(refused?.message ?? "Freighter returned no account.");
      setAccount(address);
      setPayTo((current) => current || address);
    });

  const sign = () =>
    run("sign", async () => {
      if (!account || !asset) return;
      if (!isStellarAddress(payTo)) throw new Error("payTo is not a valid Stellar address.");

      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: net.caip2,
        asset: asset.address,
        amount: parseUnits(amount, asset.decimals).toString(),
        payTo,
        maxTimeoutSeconds: 120,
        extra: PAYMENT_EXTRA,
      };
      const paymentRequired: PaymentRequired = {
        x402Version: 2,
        resource: { url: `${window.location.origin}/test`, description: "Facilitator test page", mimeType: "application/json" },
        accepts: [requirements],
      };

      const signer = {
        address: account,
        // The passphrase is part of what gets signed. Passing it makes Freighter
        // object when it is set to the other network.
        signAuthEntry: async (entry: string) => {
          const signed = await signAuthEntry(entry, { address: account, networkPassphrase: net.passphrase });
          if (signed.error || !signed.signedAuthEntry) {
            throw new Error(signed.error?.message ?? "Freighter did not sign the authorization.");
          }
          return { signedAuthEntry: signed.signedAuthEntry, signerAddress: signed.signerAddress };
        },
      };
      // USDC is already a known asset in @x402/stellar, so `allowedAssets` is not
      // an opt-in. It is a spend control, capping what this payload may authorize.
      const payment = await x402Client
        .fromConfig({
          schemes: [{ network: net.caip2, client: new ExactStellarScheme(signer, { url: net.rpc, horizonUrl: net.horizon }) }],
          spendControls: {
            allowedAssets: [{ network: net.caip2, asset: asset.address, maxAmountPerPayment: requirements.amount }],
          },
        })
        .createPaymentPayload(paymentRequired);

      setPayload({ payment, requirements });
      setSteps([]);
      setBefore(await refresh());
    });

  const post = (path: "/verify" | "/settle") =>
    run(path, async () => {
      if (!payload) return;
      const started = performance.now();
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paymentPayload: payload.payment, paymentRequirements: payload.requirements }),
      });
      const body = await response.json().catch(() => null);
      setSteps((s) => [...s, { label: path, status: response.status, ms: Math.round(performance.now() - started), body }]);
      if (path === "/settle") await refresh();
    });

  const tx = [...steps].reverse().find((s) => s.label === "/settle")?.body as { transaction?: string } | undefined;

  return (
    <motion.div
      className="mt-8 grid gap-6 lg:grid-cols-2"
      initial="hidden"
      animate="show"
      variants={{ hidden: {}, show: { transition: { staggerChildren: 0.12, delayChildren: 0.25 } } }}
    >
      <motion.section variants={panel} className="glass space-y-4 p-6">
        <h2 className="eyebrow">1 · Wallet</h2>
        <AnimatePresence mode="wait" initial={false}>
        {account ? (
          <motion.div key="account" {...appear} className="space-y-1 font-mono text-xs">
            <div className="break-all">{account}</div>
            {balances && asset && (
              <div className="space-y-0.5 text-chalk-dim">
                <div>
                  {balances.token === null ? `No ${asset.symbol} trustline` : `${formatUnits(balances.token, asset.decimals)} ${asset.symbol}`}
                </div>
                <div>{balances.xlm === null ? "Account not funded yet" : `${formatUnits(balances.xlm, XLM_DECIMALS)} XLM`}</div>
              </div>
            )}
          </motion.div>
        ) : (
          <motion.button whileTap={{ scale: 0.97 }} className="btn btn-solid" onClick={connect} disabled={busy !== null}>
            Connect Freighter
          </motion.button>
        )}
        </AnimatePresence>

        <h2 className="pt-2 eyebrow">2 · Payment</h2>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Asset
          <select className={field} value={assetAddress} onChange={(e) => setAssetAddress(e.target.value)}>
            {net.assets.map((a) => (
              <option key={a.address} value={a.address}>
                {a.symbol} · {a.address}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Amount ({asset?.symbol})
          <input className={field} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
        </label>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Pay to (defaults to your own address)
          <input className={field} value={payTo} onChange={(e) => setPayTo(e.target.value.trim())} placeholder="G…" />
        </label>

        <div className="flex flex-wrap gap-2 pt-2">
          <motion.button whileTap={{ scale: 0.97 }} className={button} onClick={sign} disabled={!account || !asset || busy !== null}>
            {busy === "sign" ? "Signing…" : "Sign authorization"}
          </motion.button>
          <motion.button whileTap={{ scale: 0.97 }} className={button} onClick={() => post("/verify")} disabled={!payload || busy !== null}>
            {busy === "/verify" ? "Verifying…" : "Verify"}
          </motion.button>
          <motion.button whileTap={{ scale: 0.97 }} className="btn btn-solid" onClick={() => post("/settle")} disabled={!payload || busy !== null}>
            {busy === "/settle" ? "Settling…" : "Settle"}
          </motion.button>
        </div>

        {!asset && (
          <p className="text-xs text-danger">
            No allowlisted asset on {net.name}, so there is nothing to settle here.
          </p>
        )}
        {balances?.token === null && asset && (
          <p className="text-xs text-testnet">
            A Stellar account must add a trustline before it can hold {asset.symbol}. Add {asset.symbol} in Freighter
            {net.faucet && (
              <>
                , then get some from the{" "}
                <a className="underline underline-offset-4" href={net.faucet} target="_blank" rel="noreferrer">
                  Circle faucet
                </a>
              </>
            )}
            . The account you pay needs a trustline too.
          </p>
        )}
        {account && payTo === account && (
          <p className="text-xs text-testnet">
            Paying yourself: your {asset?.symbol} will net to zero. The XLM check still holds.
          </p>
        )}
        <AnimatePresence>
          {error && (
            <motion.p key={error} {...appear} className="text-xs break-words text-danger">
              {error}
            </motion.p>
          )}
        </AnimatePresence>
      </motion.section>

      <motion.section variants={panel} layout="size" className="glass space-y-4 p-6">
        <h2 className="eyebrow">3 · Results</h2>
        <AnimatePresence mode="popLayout">
        {!payload && (
          <motion.p key="empty" {...appear} className="text-xs text-chalk-dim">
            Sign an authorization to begin. Signing costs nothing.
          </motion.p>
        )}

        {payload && (
          <motion.details key="payload" {...appear} className="text-xs">
            <summary className="cursor-pointer text-chalk-dim">Signed payload</summary>
            <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-ink-line bg-black/60 p-3 font-mono text-[11px]">
              {JSON.stringify(payload.payment, null, 2)}
            </pre>
          </motion.details>
        )}

        {steps.map((step, i) => (
          <motion.div key={`step-${i}`} {...appear} className="text-xs">
            <div className="font-mono">
              <span className="text-white">{step.label}</span>{" "}
              <span className={step.status === 200 ? "text-mainnet" : "text-danger"}>{step.status}</span>{" "}
              <span className="text-chalk-dim">{step.ms}ms</span>
            </div>
            <pre className="mt-1 max-h-64 overflow-auto rounded-lg border border-ink-line bg-black/60 p-3 font-mono text-[11px]">
              {JSON.stringify(step.body, null, 2)}
            </pre>
          </motion.div>
        ))}

        {tx?.transaction && (
          <motion.a
            key="tx"
            {...appear}
            className="block font-mono text-xs break-all text-mainnet hover:underline"
            href={explorerTxUrl(key, tx.transaction)}
            target="_blank"
            rel="noreferrer"
          >
            {tx.transaction} ↗
          </motion.a>
        )}

        {tx?.transaction && before && balances && asset && (() => {
          const xlmDelta = (balances.xlm ?? 0n) - (before.xlm ?? 0n);
          const sponsored = xlmDelta === 0n;
          return (
            <motion.div key="diff" {...appear} className="space-y-1 font-mono text-xs text-chalk-dim">
              <div>
                {asset.symbol}: {formatUnits((balances.token ?? 0n) - (before.token ?? 0n), asset.decimals)}
              </div>
              <div className={sponsored ? "text-mainnet" : "text-danger"}>XLM: {formatUnits(xlmDelta, XLM_DECIMALS)}</div>
              <div className={sponsored ? "text-mainnet" : "text-danger"}>
                {sponsored ? "your XLM did not move — we paid the fee" : "your XLM changed since you signed"}
              </div>
            </motion.div>
          );
        })()}
        </AnimatePresence>
      </motion.section>
    </motion.div>
  );
}
