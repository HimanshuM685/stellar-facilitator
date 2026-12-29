/**
 * Prepares Stellar Testnet accounts for local development and `pnpm smoke`.
 *
 *   pnpm setup-testnet
 *
 * Generates whichever keys are missing from .env.local, funds the accounts with
 * Friendbot, adds the USDC trustlines the payer and merchant need, and creates the
 * channel accounts. Existing
 * keys are kept, so it is safe to run again, which is also how to recover after a
 * Testnet reset wipes every account.
 *
 * Private keys go to .env.local (git-ignored) and are never printed.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Asset, BASE_FEE, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { rpcFor, tokenBalance, xlmBalance } from "../lib/chain";
import { NETWORKS } from "../lib/networks";
import { formatUnits } from "../lib/units";
import { createChannels } from "./setup-channels";

const ENV_FILE = ".env.local";
const CHANNELS = "10";
const net = "testnet";
const { passphrase, friendbot, faucet, assets } = NETWORKS[net];
const usdc = assets[0]!;

const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
const added: string[] = [];

/** The configured value, or a new one queued for .env.local. */
function setting(name: string, generate = () => Keypair.random().secret()): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  process.env[name] = generate();
  added.push(`${name}=${process.env[name]}`);
  return process.env[name];
}

const main = Keypair.fromSecret(setting("FACILITATOR_PRIVATE_KEY"));
setting("CHANNEL_COUNT", () => CHANNELS);
const payer = Keypair.fromSecret(setting("SMOKE_PAYER_PRIVATE_KEY"));
const merchant = Keypair.fromSecret(setting("SMOKE_MERCHANT_PRIVATE_KEY"));

// Written before anything is funded, so an interrupted run never strands an account.
if (added.length > 0) {
  const gap = existing && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(ENV_FILE, `${gap}\n# Testnet only, from pnpm setup-testnet\n${added.join("\n")}\n`, { mode: 0o600 });
  console.log(`Wrote ${added.length} new setting(s) to ${ENV_FILE}\n`);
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

await Promise.all([main, payer, merchant].map((k) => fund(k.publicKey())));
await Promise.all([payer, merchant].map(trustUsdc));
await createChannels(net, true);

console.log(`facilitator  ${main.publicKey()}`);
console.log(`merchant     ${merchant.publicKey()}`);
console.log(`payer        ${payer.publicKey()}`);

const balance = (await tokenBalance(net, usdc, payer.publicKey())) ?? 0n;
console.log(`\npayer holds ${formatUnits(balance, usdc.decimals)} USDC`);
if (balance === 0n) {
  console.log(`Next: send the payer Testnet USDC from ${faucet} (choose Stellar), then run pnpm smoke.`);
}
