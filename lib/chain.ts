/**
 * Stellar plumbing: RPC clients, the facilitator's keys, and the few chain reads
 * the guards and /health need. Verification and settlement themselves live in
 * @x402/stellar.
 */

import { Address, Asset, Keypair, rpc, scValToNative, StrKey, Transaction } from "@stellar/stellar-sdk";
import { createEd25519Signer, type FacilitatorStellarSigner } from "@x402/stellar";
import { NETWORK_KEYS, NETWORKS, type AssetDef, type NetworkKey } from "./networks";

const servers = new Map<NetworkKey, rpc.Server>();

/**
 * The endpoints the server uses. An operator's RPC_URL_* may carry an API key,
 * so it is read here and never put in NETWORKS, which pages render.
 */
export function rpcConfigFor(net: NetworkKey): { url: string; horizonUrl: string } {
  const suffix = net.toUpperCase();
  return {
    url: process.env[`RPC_URL_${suffix}`] || NETWORKS[net].rpc,
    horizonUrl: process.env[`HORIZON_URL_${suffix}`] || NETWORKS[net].horizon,
  };
}

export function rpcFor(net: NetworkKey): rpc.Server {
  let server = servers.get(net);
  if (!server) {
    const { url } = rpcConfigFor(net);
    server = new rpc.Server(url, { allowHttp: url.startsWith("http://") });
    servers.set(net, server);
  }
  return server;
}

/** An account (`G…`) or contract (`C…`) address, checksum included. */
export const isStellarAddress = (value: unknown): value is string =>
  typeof value === "string" && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));

/* ------------------------------------------------------------------ *
 * Keys
 * ------------------------------------------------------------------ */

/** Dashboards often store a key quoted or with stray whitespace. Accept both. */
const clean = (raw: string) => raw.trim().replace(/^["']|["']$/g, "").trim();

/** Never puts the offending value in the message: it may be a real key with a typo. */
function parseSecret(raw: string, name: string): string {
  const secret = clean(raw);
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new Error(`${name} must be a Stellar secret key: 56 characters starting with S`);
  }
  return secret;
}

export type FacilitatorKeys = {
  /** Pays every fee. */
  payer: string;
  /**
   * Accounts whose sequence numbers settlements consume, one settlement at a
   * time each. Just the fee payer unless CHANNEL_SECRET_KEYS is set.
   */
  sources: string[];
  secrets: Map<string, string>;
};

/** Pure over its input so the parsing rules are testable. */
export function readKeys(env: Record<string, string | undefined>): FacilitatorKeys {
  const raw = env.FACILITATOR_SECRET_KEY;
  if (!raw?.trim()) throw new Error("FACILITATOR_SECRET_KEY is not set");
  const main = parseSecret(raw, "FACILITATOR_SECRET_KEY");
  const payer = Keypair.fromSecret(main).publicKey();
  const secrets = new Map([[payer, main]]);

  const channels = clean(env.CHANNEL_SECRET_KEYS ?? "")
    .split(",")
    .filter((s) => s.trim())
    .map((s) => {
      const secret = parseSecret(s, "Each entry in CHANNEL_SECRET_KEYS");
      const address = Keypair.fromSecret(secret).publicKey();
      secrets.set(address, secret);
      return address;
    });

  return { payer, sources: channels.length > 0 ? [...new Set(channels)] : [payer], secrets };
}

let cachedKeys: FacilitatorKeys | undefined;

/** The same keys serve both networks, so there is one address to fund on each. */
export const facilitatorKeys = (): FacilitatorKeys => (cachedKeys ??= readKeys(process.env));

export function signerFor(net: NetworkKey, address: string): FacilitatorStellarSigner {
  const secret = facilitatorKeys().secrets.get(address);
  if (!secret) throw new Error(`No key for ${address}`);
  return createEd25519Signer(secret, NETWORKS[net].caip2);
}

/* ------------------------------------------------------------------ *
 * Balances
 * ------------------------------------------------------------------ */

/** 0.5 XLM, held back per ledger entry an account owns, plus two for the account itself. */
const BASE_RESERVE_STROOPS = 5_000_000n;

/**
 * XLM an account can actually spend on fees, in stroops. The raw balance
 * overstates it: the reserve cannot be spent. Sponsored reserves are ignored,
 * which only ever makes this estimate slightly off for unusual accounts.
 */
export async function spendableXlm(net: NetworkKey, address: string): Promise<bigint> {
  const entry = await rpcFor(net).getAccountEntry(address);
  const reserve = BigInt(2 + entry.numSubEntries) * BASE_RESERVE_STROOPS;
  return entry.balance > reserve ? entry.balance - reserve : 0n;
}

/** The RPC client reports a missing ledger entry by throwing. Anything else is a real failure. */
async function orNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (/not found/i.test((error as Error).message)) return null;
    throw error;
  }
}

/** Total XLM in stroops, or null when the account does not exist on this network. */
export async function xlmBalance(net: NetworkKey, address: string): Promise<bigint | null> {
  return (await orNull(rpcFor(net).getAccountEntry(address)))?.balance ?? null;
}

/** Token balance in base units, or null when a `G…` account has no trustline (or does not exist). */
export async function tokenBalance(net: NetworkKey, asset: AssetDef, address: string): Promise<bigint | null> {
  const found = await orNull(
    rpcFor(net).getAssetBalance(address, new Asset(asset.symbol, asset.issuer), NETWORKS[net].passphrase),
  );
  return found?.balanceEntry ? BigInt(found.balanceEntry.amount) : null;
}

/* ------------------------------------------------------------------ *
 * Reading a payment payload
 * ------------------------------------------------------------------ */

export type Authorization = { payer: string; nonce: string };

/**
 * Who a payload claims is paying, and the nonce of their authorization entry.
 *
 * These are claims: @x402/stellar proves the signature later. That is enough for
 * rate-limit buckets and duplicate detection, because a payload naming someone
 * else's address cannot settle. Anything unparseable returns undefined and is
 * left for the library to reject with its own reason.
 */
export function readAuthorization(net: NetworkKey, payload: unknown): Authorization | undefined {
  try {
    const xdr = (payload as { payload?: { transaction?: unknown } }).payload?.transaction;
    if (typeof xdr !== "string") return undefined;
    const op = new Transaction(xdr, NETWORKS[net].passphrase).operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return undefined;

    const payer: unknown = scValToNative(op.func.invokeContract.args[0]!);
    if (!isStellarAddress(payer)) return undefined;

    for (const { credentials } of op.auth ?? []) {
      const signed =
        credentials.type === "sorobanCredentialsAddress"
          ? credentials.address
          : credentials.type === "sorobanCredentialsAddressV2"
            ? credentials.addressV2
            : undefined;
      if (signed && Address.fromScAddress(signed.address).toString() === payer) {
        return { payer, nonce: signed.nonce.toString() };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when the payer's transaction carries preconditions. @x402/stellar copies
 * them into the transaction we submit, so they could make it impossible to
 * include while it holds a source account. Real clients set none.
 */
export function hasPreconditions(net: NetworkKey, payload: unknown): boolean {
  try {
    const xdr = (payload as { payload?: { transaction?: unknown } }).payload?.transaction;
    if (typeof xdr !== "string") return false;
    const tx = new Transaction(xdr, NETWORKS[net].passphrase);
    return Boolean(
      tx.ledgerBounds ||
        tx.minAccountSequence ||
        tx.minAccountSequenceAge ||
        tx.minAccountSequenceLedgerGap ||
        tx.extraSigners?.length,
    );
  } catch {
    return false; // Unparseable: the library rejects it with its own reason.
  }
}

/* ------------------------------------------------------------------ *
 * Asset verification
 * ------------------------------------------------------------------ */

export type AssetCheck = {
  net: NetworkKey;
  asset: AssetDef;
  /** The contract id that Circle's issuer deterministically produces on this network. */
  derivedAddress: string;
  onChainSymbol: string;
  onChainDecimals: number;
  ok: boolean;
};

/**
 * Proves a registry entry two ways. The contract id of a classic asset is a hash
 * of its code, issuer and network, so deriving it shows the address really is
 * that issuer's USDC; reading the contract shows it is deployed and has the
 * decimals every amount here is computed with.
 */
export async function checkAsset(net: NetworkKey, asset: AssetDef): Promise<AssetCheck> {
  const { passphrase } = NETWORKS[net];
  const derivedAddress = new Asset(asset.symbol, asset.issuer).contractId(passphrase);
  const [symbol, decimals] = await Promise.all([
    rpcFor(net).queryContract<string>(asset.address, "symbol", null, passphrase),
    rpcFor(net).queryContract<number>(asset.address, "decimals", null, passphrase),
  ]);
  const onChainSymbol = String(symbol.result);
  const onChainDecimals = Number(decimals.result);
  return {
    net,
    asset,
    derivedAddress,
    onChainSymbol,
    onChainDecimals,
    ok: derivedAddress === asset.address && onChainSymbol === asset.symbol && onChainDecimals === asset.decimals,
  };
}

export const checkAllAssets = (): Promise<AssetCheck[]> =>
  Promise.all(NETWORK_KEYS.flatMap((net) => NETWORKS[net].assets.map((asset) => checkAsset(net, asset))));
