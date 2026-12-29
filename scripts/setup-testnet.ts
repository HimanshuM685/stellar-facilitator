/**
 * Prepares Stellar Testnet accounts for local development and `pnpm smoke`.
 *
 *   pnpm setup-testnet
 *
 * Generates whichever keys are missing from .env.local, funds the accounts with
 * Friendbot, and adds the USDC trustlines the payer and merchant need. Existing
 * keys are kept, so it is safe to run again, which is also how to recover after a
 * Testnet reset wipes every account.
 *
 * Secret keys go to .env.local (git-ignored) and are never printed.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Asset, BASE_FEE, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { rpcFor, tokenBalance, xlmBalance } from "../lib/chain";
import { NETWORKS } from "../lib/networks";
import { formatUnits } from "../lib/units";

const ENV_FILE = ".env.local";
const CHANNELS = 3;
const net = "testnet";
const { passphrase, friendbot, faucet, assets } = NETWORKS[net];
const usdc = assets[0]!;

const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
const added: string[] = [];

/** The configured value, or a freshly generated one queued for .env.local. */
function secret(name: string, generate = () => Keypair.random().secret()): string {
  const current = process.env[name]?.trim();
  if (current) return current;
  const value = generate();
  added.push(`${name}=${value}`);
  return value;
}

const main = Keypair.fromSecret(secret("FACILITATOR_SECRET_KEY"));
const channels = secret("CHANNEL_SECRET_KEYS", () =>
  Array.from({ length: CHANNELS }, () => Keypair.random().secret()).join(","),
)
  .split(",")
  .map((s) => Keypair.fromSecret(s.trim()));
const payer = Keypair.fromSecret(secret("SMOKE_PAYER_SECRET_KEY"));
const merchant = Keypair.fromSecret(secret("SMOKE_MERCHANT_SECRET_KEY"));

// Written before anything is funded, so an interrupted run never strands an account.
if (added.length > 0) {
  const gap = existing && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(ENV_FILE, `${gap}\n# Testnet only, from pnpm setup-testnet\n${added.join("\n")}\n`, { mode: 0o600 });
  console.log(`Wrote ${added.length} new key(s) to ${ENV_FILE}\n`);
}

async function fund(address: string): Promise<void> {
  if ((await xlmBalance(net, address)) !== null) return;
  const response = await fetch(`${friendbot}?addr=${address}`);
  if (!response.ok) throw new Error(`Friendbot returned ${response.status} for ${address}`);
}

async function trustUsdc(account: Keypair): Promise<void> {
  if ((await tokenBalance(net, usdc, account.publicKey())) !== null) return;
  const server = rpcFor(net);
  const tx = new TransactionBuilder(await server.getAccount(account.publicKey()), {
    fee: String(Number(BASE_FEE) * 10),
    networkPassphrase: passphrase,
  })
    .addOperation(Operation.changeTrust({ asset: new Asset(usdc.symbol, usdc.issuer) }))
    .setTimeout(60)
    .build();
  tx.sign(account);
  const { hash, status } = await server.sendTransaction(tx);
  if (status !== "PENDING") throw new Error(`Trustline transaction was not accepted: ${status}`);
  const result = await server.pollTransaction(hash, { attempts: 30 });
  if (result.status !== "SUCCESS") throw new Error(`Trustline transaction ${hash} ended as ${result.status}`);
}

await Promise.all([main, ...channels, payer, merchant].map((k) => fund(k.publicKey())));
await Promise.all([payer, merchant].map(trustUsdc));

console.log(`facilitator  ${main.publicKey()}`);
channels.forEach((k, i) => console.log(`channel ${i + 1}    ${k.publicKey()}`));
console.log(`merchant     ${merchant.publicKey()}`);
console.log(`payer        ${payer.publicKey()}`);

const balance = (await tokenBalance(net, usdc, payer.publicKey())) ?? 0n;
console.log(`\npayer holds ${formatUnits(balance, usdc.decimals)} USDC`);
if (balance === 0n) {
  console.log(`Next: send the payer Testnet USDC from ${faucet} (choose Stellar), then run pnpm smoke.`);
}
