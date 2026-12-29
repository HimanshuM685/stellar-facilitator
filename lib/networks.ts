/**
 * Single source of truth for the Stellar networks and the assets this
 * facilitator will sponsor fees for. Everything else — RPC clients, guards, docs
 * components, table names, the /assets endpoint — reads from here.
 *
 * USDC is the only asset served. The payer's USDC moves by exactly the amount
 * they signed for; the facilitator pays the network fee in XLM. The payer signs
 * a Soroban authorization entry, never a transaction, so it spends no XLM.
 *
 * Futurenet is absent because @x402/stellar does not support it.
 */

export type NetworkKey = "testnet" | "mainnet";

export type AssetDef = {
  symbol: string;
  /** Human label for the UI and docs. */
  label: string;
  /** SEP-41 token contract (`C…`). What `accepts.asset` must be. */
  address: string;
  /**
   * The classic issuer (`G…`) behind the contract. A `G…` account needs a
   * trustline to this issuer before it can receive the asset.
   */
  issuer: string;
  decimals: number;
};

export type NetworkDef = {
  key: NetworkKey;
  /** CAIP-2 identifier used on the wire by x402. */
  caip2: `stellar:${string}`;
  name: string;
  /** Mixed into every signature, which is what binds one to a single network. */
  passphrase: string;
  rpc: string;
  /** @x402/stellar reads recent ledger close times from Horizon to bound expiry. */
  horizon: string;
  explorer: string;
  /** Free USDC. Testnet only. */
  faucet: string | null;
  /** Free XLM. Testnet only. */
  friendbot: string | null;
  /** This network's payment log. A literal — never request input. */
  table: "stellar_payments_testnet" | "stellar_payments_mainnet";
  assets: AssetDef[];
};

/** What every Stellar `exact` requirement carries in `extra`. */
export const PAYMENT_EXTRA = { areFeesSponsored: true } as const;

export const NETWORKS: Record<NetworkKey, NetworkDef> = {
  testnet: {
    key: "testnet",
    caip2: "stellar:testnet",
    name: "Stellar Testnet",
    passphrase: "Test SDF Network ; September 2015",
    rpc: process.env.RPC_URL_TESTNET || "https://soroban-testnet.stellar.org",
    horizon: process.env.HORIZON_URL_TESTNET || "https://horizon-testnet.stellar.org",
    explorer: "https://stellar.expert/explorer/testnet",
    faucet: "https://faucet.circle.com",
    friendbot: "https://friendbot.stellar.org",
    table: "stellar_payments_testnet",
    assets: [
      {
        symbol: "USDC",
        label: "USD Coin",
        address: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        decimals: 7,
      },
    ],
  },
  mainnet: {
    key: "mainnet",
    caip2: "stellar:pubnet",
    name: "Stellar",
    passphrase: "Public Global Stellar Network ; September 2015",
    rpc: process.env.RPC_URL_MAINNET || "https://mainnet.sorobanrpc.com",
    horizon: process.env.HORIZON_URL_MAINNET || "https://horizon.stellar.org",
    explorer: "https://stellar.expert/explorer/public",
    faucet: null,
    friendbot: null,
    table: "stellar_payments_mainnet",
    assets: [
      {
        symbol: "USDC",
        label: "USD Coin",
        address: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
        issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
        decimals: 7,
      },
    ],
  },
};

export const NETWORK_KEYS = Object.keys(NETWORKS) as NetworkKey[];

/** Narrows an untrusted string to a NetworkKey. */
export function isNetworkKey(value: unknown): value is NetworkKey {
  return typeof value === "string" && Object.hasOwn(NETWORKS, value);
}

/** Resolves a CAIP-2 identifier from the wire to a network, or undefined. */
export function networkByCaip2(caip2: string): NetworkDef | undefined {
  return NETWORK_KEYS.map((k) => NETWORKS[k]).find((n) => n.caip2 === caip2);
}

/**
 * Looks up an allowlisted asset by contract within a single network.
 *
 * The comparison is exact on purpose. Stellar addresses are base32 with a
 * checksum and exist only in upper case, so a differently-cased string is not
 * another spelling of the same address, it is not an address.
 */
export function findAsset(net: NetworkKey, address: string): AssetDef | undefined {
  return NETWORKS[net].assets.find((a) => a.address === address);
}

export function explorerTxUrl(net: NetworkKey, txHash: string): string {
  return `${NETWORKS[net].explorer}/tx/${txHash}`;
}

/** Accounts (`G…`) and contracts (`C…`) live under different explorer paths. */
export function explorerAddressUrl(net: NetworkKey, address: string): string {
  return `${NETWORKS[net].explorer}/${address.startsWith("C") ? "contract" : "account"}/${address}`;
}
