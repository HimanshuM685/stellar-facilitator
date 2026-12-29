/**
 * End-to-end proof against a running facilitator: a payer signs, a real payment
 * settles, and the payer is charged nothing but the amount it authorized.
 *
 *   pnpm smoke
 *   pnpm smoke --parallel=3
 *   pnpm smoke --network=mainnet --url=https://facilitator.example
 *   pnpm smoke --parallel=20 --url=http://localhost:3001,http://localhost:3002
 *
 * Several URLs are treated as instances of one facilitator and share the payments
 * between them, which shows that they coordinate.
 *
 * The payload is built with the same @x402/stellar client a real agent uses, then
 * posted straight to /verify and /settle, so this exercises the facilitator
 * itself rather than any particular merchant integration.
 *
 * Required (`pnpm setup-testnet` creates all of it except the USDC):
 *   SMOKE_PAYER_PRIVATE_KEY     an account holding USDC
 *   SMOKE_PAY_TO               where the payment lands, or
 *   SMOKE_MERCHANT_PRIVATE_KEY  the account to derive it from
 */

import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { x402Client } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { isStellarAddress, rpcConfigFor, tokenBalance, xlmBalance } from "../lib/chain";
import { explorerTxUrl, isNetworkKey, NETWORKS, PAYMENT_EXTRA, type NetworkKey } from "../lib/networks";
import { formatUnits, XLM_DECIMALS } from "../lib/units";

const arg = (name: string, fallback: string): string =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

const network = arg("network", "testnet");
assert.ok(isNetworkKey(network), `--network must be one of: ${Object.keys(NETWORKS).join(", ")}`);
const net: NetworkKey = network;
const { caip2, name: networkName, assets } = NETWORKS[net];
const asset = assets[0]!;

const urls = arg("url", process.env.NEXT_PUBLIC_FACILITATOR_URL || "http://localhost:3000")
  .split(",")
  .map((u) => u.replace(/\/$/, ""));
const baseUrl = urls[0]!;
const amount = BigInt(arg("amount", "100000"));
const parallel = Number(arg("parallel", "1"));
assert.ok(Number.isInteger(parallel) && parallel >= 1, "--parallel must be a positive integer");
const total = amount * BigInt(parallel);

const secret = process.env.SMOKE_PAYER_PRIVATE_KEY;
assert.ok(secret, "SMOKE_PAYER_PRIVATE_KEY is not set (run pnpm setup-testnet)");
const payer = Keypair.fromSecret(secret).publicKey();
const merchantSecret = process.env.SMOKE_MERCHANT_PRIVATE_KEY;
const payTo = process.env.SMOKE_PAY_TO || (merchantSecret && Keypair.fromSecret(merchantSecret).publicKey());
assert.ok(isStellarAddress(payTo), "Set SMOKE_PAY_TO or SMOKE_MERCHANT_PRIVATE_KEY");
// A self-payment nets to zero and would pass every assertion while proving nothing.
assert.notEqual(payTo, payer, "the payee must differ from the payer; paying yourself proves nothing");

const usdc = (v: bigint) => `${formatUnits(v, asset.decimals)} ${asset.symbol}`;
const xlm = (v: bigint) => `${formatUnits(v, XLM_DECIMALS)} XLM`;

console.log(`network     ${networkName} (${caip2})`);
console.log(`payer       ${payer}`);
console.log(`payTo       ${payTo}`);
console.log(`amount      ${usdc(amount)}${parallel > 1 ? ` x ${parallel}, at once` : ""}`);
console.log(`facilitator ${urls.join(" and ")}\n`);

const post = async (path: string, body: unknown, instance = 0) => {
  const response = await fetch(`${urls[instance % urls.length]}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

/* 1. The facilitator must advertise this network, and tell clients it pays. */

const supported = (await (await fetch(`${baseUrl}/supported`)).json()) as {
  kinds: { scheme: string; network: string; extra?: Record<string, unknown> }[];
};
const kind = supported.kinds.find((k) => k.network === caip2 && k.scheme === "exact");
assert.ok(kind, `/supported does not advertise exact on ${caip2}`);
assert.deepEqual(kind.extra, PAYMENT_EXTRA, "/supported must advertise sponsored fees");
const { signer } = (await (await fetch(`${baseUrl}/health`)).json()) as { signer: string };
assert.ok(isStellarAddress(signer), "/health publishes no signer address");
console.log(`ok  /supported advertises this network, fees paid by ${signer}`);

/* 2. Starting balances. */

const snapshot = async () => {
  const [payerUsdc, payerXlm, merchantUsdc, signerXlm] = await Promise.all([
    tokenBalance(net, asset, payer),
    xlmBalance(net, payer),
    tokenBalance(net, asset, payTo),
    xlmBalance(net, signer),
  ]);
  return { payerUsdc, payerXlm, merchantUsdc, signerXlm };
};
const before = await snapshot();
assert.ok(before.payerUsdc !== null, "the payer has no USDC trustline; run pnpm setup-testnet");
assert.ok(before.merchantUsdc !== null, "payTo has no USDC trustline, so it cannot be paid");
assert.ok(before.payerUsdc >= total, `the payer holds ${usdc(before.payerUsdc)}, needs ${usdc(total)}; use ${NETWORKS[net].faucet}`);
assert.ok(before.signerXlm, "the facilitator's signer holds no XLM");
console.log(`    payer    ${usdc(before.payerUsdc)}, ${xlm(before.payerXlm ?? 0n)}`);
console.log(`    signer   ${xlm(before.signerXlm)}`);

/* 3. Build the payments the way a real agent would. */

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: caip2,
  asset: asset.address,
  amount: amount.toString(),
  payTo,
  maxTimeoutSeconds: 60,
  extra: PAYMENT_EXTRA,
};
const paymentRequired: PaymentRequired = {
  x402Version: 2,
  resource: { url: `${baseUrl}/smoke`, description: "Facilitator smoke test", mimeType: "application/json" },
  accepts: [requirements],
};
const client = x402Client.fromConfig({
  schemes: [
    { network: caip2, client: new ExactStellarScheme(createEd25519Signer(secret, caip2), rpcConfigFor(net)) },
  ],
  spendControls: { allowedAssets: [{ network: caip2, asset: asset.address, maxAmountPerPayment: amount.toString() }] },
});
const payloads = await Promise.all(Array.from({ length: parallel }, () => client.createPaymentPayload(paymentRequired)));
console.log(`ok  signed ${parallel} authorization(s); the payer sent no transaction`);

/* 4. Verify, and prove that a tampered request is refused. */

const body = (paymentPayload: PaymentPayload, paymentRequirements = requirements) => ({ paymentPayload, paymentRequirements });

const verified = await post("/verify", body(payloads[0]!));
assert.equal(verified.body.isValid, true, `/verify rejected (${verified.status}): ${JSON.stringify(verified.body)}`);
assert.equal(verified.body.payer, payer, "/verify reported a different payer");
console.log("ok  /verify accepted, payer read correctly");

for (const [what, change] of [
  ["a different recipient", { payTo: signer }],
  ["a larger amount", { amount: (amount + 1n).toString() }],
] as const) {
  const tampered = await post("/verify", body(payloads[0]!, { ...requirements, ...change }));
  assert.equal(tampered.body.isValid, false, `/verify accepted ${what}`);
  console.log(`ok  /verify refuses ${what} (${tampered.body.invalidReason})`);
}

/* 5. Settle. The first payment is sent twice at once: exactly one may win. */

const started = Date.now();
const [duplicates, rest] = await Promise.all([
  Promise.all([post("/settle", body(payloads[0]!)), post("/settle", body(payloads[0]!), 1)]),
  Promise.all(payloads.slice(1).map((p, i) => post("/settle", body(p), i))),
]);
const elapsed = Date.now() - started;

const wins = duplicates.filter((r) => r.body.success === true);
assert.equal(wins.length, 1, `a doubled payment must settle exactly once: ${JSON.stringify(duplicates.map((d) => d.body))}`);
console.log(`ok  the same payment sent twice settled once (other: ${duplicates.find((r) => !r.body.success)?.body.errorReason})`);

const settled = [...wins, ...rest];
for (const result of settled) {
  assert.equal(result.body.success, true, `/settle failed (${result.status}): ${JSON.stringify(result.body)}`);
  assert.match(String(result.body.transaction), /^[0-9a-f]{64}$/, "/settle returned no transaction hash");
  console.log(`    ${explorerTxUrl(net, String(result.body.transaction))}`);
}
console.log(`ok  ${settled.length} payment(s) confirmed in ${elapsed}ms`);

const replay = await post("/settle", body(payloads[0]!), 1);
assert.equal(replay.body.success, false, "a settled authorization was accepted again");
console.log(`ok  replaying it is refused (${replay.body.errorReason})`);

/* 6. The assertions the service exists for. */

const after = await snapshot();
assert.equal(before.payerUsdc - after.payerUsdc!, total, "the payer's USDC did not fall by exactly the authorized amount");
assert.equal(after.payerXlm, before.payerXlm, "the payer's XLM changed, so it was charged a fee");
assert.equal(after.merchantUsdc! - before.merchantUsdc, total, "payTo did not receive exactly the authorized amount");
const fees = before.signerXlm - after.signerXlm!;
assert.ok(fees > 0n, "the facilitator's XLM did not fall, so who paid the fee?");
console.log(`ok  ${usdc(total)} moved payer -> payTo, exactly`);
console.log("ok  the payer's XLM did not change by a single stroop");
console.log(`ok  the facilitator paid ${xlm(fees)} in fees (${xlm(fees / BigInt(parallel))} each)`);

/* 7. And it should be in the public log, when there is one. */

const logs = await fetch(`${baseUrl}/api/logs?network=${net}&limit=200`);
if (logs.status === 503) {
  console.log("--  payment log not checked: no database is configured");
} else {
  const { rows } = (await logs.json()) as { rows: { tx_hash: string | null; ok: boolean; fee_stroops: string | null }[] };
  const mine = settled.map((s) => rows.find((row) => row.tx_hash === s.body.transaction));
  assert.ok(mine.every((row) => row?.ok), "a settlement is missing from /api/logs");
  const logged = mine.reduce((sum, row) => sum + BigInt(row!.fee_stroops ?? 0), 0n);
  assert.equal(logged, fees, "the logged fees do not match what the signer actually spent");
  console.log("ok  logged, with fees matching the signer's balance to the stroop");
}

console.log("\nAll smoke checks passed.");
