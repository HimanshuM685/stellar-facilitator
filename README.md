# stellar-facilitator

**Let your API charge per request in USDC on Stellar, without your customers paying network fees.**

An [x402](https://docs.x402.org) v2 facilitator for [Stellar](https://developers.stellar.org) mainnet and Testnet. Your API asks for payment, the customer signs an authorization, and this service puts the payment on-chain and pays the XLM fee.

It ships with a documentation site, a public log of every settlement, a directory of paid APIs (the Bazaar), and a browser test page at `/test`.

| | |
| --- | --- |
| **Token** | Circle's USDC, on both networks |
| **Networks** | `stellar:testnet` and `stellar:pubnet`, from one URL. Mainnet settlement is off by default. |
| **Integration** | The official `@x402/*` packages, unchanged. You only change the facilitator URL. |
| **Custody** | None. USDC goes straight from the payer to the merchant. |

## How a payment works

```mermaid
sequenceDiagram
    autonumber
    participant P as Payer<br/>(wallet or agent)
    participant M as Your API<br/>(x402 middleware)
    participant F as This facilitator
    participant C as Stellar

    P->>M: GET /api/report
    M-->>P: 402 Payment Required<br/>price, token, payTo
    Note over P: Signs a Soroban authorization entry<br/>for transfer(from, to, amount)
    P->>M: GET /api/report<br/>PAYMENT-SIGNATURE
    M->>F: POST /verify
    F->>C: simulate
    F-->>M: isValid: true
    Note over M: Your handler runs
    M->>F: POST /settle
    F->>C: new transaction: our source account,<br/>our fee, the payer's authorization
    C-->>F: included in a ledger
    F-->>M: tx hash
    M-->>P: 200 OK + content
```

The signature fixes the recipient, the amount, an expiry and a single-use nonce. All we can decide is whether to submit it.

## Quick start

Needs Node 22.12+ and pnpm.

```bash
pnpm install
pnpm setup-testnet       # creates and funds Testnet accounts, writes .env.local
pnpm verify-assets       # checks the USDC addresses against both live networks
pnpm dev                 # http://localhost:3000
```

To run a real payment, send Testnet USDC to the payer address that `setup-testnet` printed, from <https://faucet.circle.com> (choose Stellar). Then, with the server running:

```bash
pnpm smoke
```

## Accept payments

```bash
npm install @x402/core @x402/stellar @x402/express
```

```ts
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";

const app = express();

const resourceServer = new x402ResourceServer(
  new HTTPFacilitatorClient({ url: "https://your-facilitator.example" }),
).register("stellar:testnet", new ExactStellarScheme());

app.use(
  paymentMiddleware(
    {
      "GET /api/report": {
        accepts: { scheme: "exact", network: "stellar:testnet", payTo: "GYOUR_MERCHANT_ADDRESS", price: "$0.01" },
        description: "One generated report",
      },
    },
    resourceServer,
  ),
);

app.get("/api/report", (_req, res) => res.json({ report: "the paid content" }));
app.listen(3000);
```

> **The `payTo` account needs a USDC trustline**, or every payment to it fails. That is a Stellar rule. The [merchant guide](content/docs/quickstart-merchant.mdx) shows how to add one, and covers Hono and Next.js.

## Pay for an API

```bash
npm install @x402/fetch @x402/stellar
```

```ts
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const network = "stellar:testnet";
const signer = createEd25519Signer(process.env.AGENT_PRIVATE_KEY!, network);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  // Mainnet has no default RPC, so there you must pass { url } as a second argument.
  schemes: [{ network, client: new ExactStellarScheme(signer) }],
  spendControls: {
    allowedAssets: [
      { network, asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", maxAmountPerPayment: "500000" }, // 0.05 USDC
    ],
  },
});

const response = await fetchWithPayment("https://api.example.com/api/report");
```

Full guide: [content/docs/quickstart-agent.mdx](content/docs/quickstart-agent.mdx).

## Architecture

- **Protocol work is not written here.** Checking the payload, the authorization, its expiry, the simulation and the transfer events, and building and confirming the transaction, are all done by the official `@x402/stellar`.
- **Guards run first** (`lib/guards.ts`): allowlist, minimum amount, rate limits, then for `/settle` the mainnet switch and our XLM balance.
- **Any number of server instances can share one key** (`lib/coordinator.ts`). A Stellar account has one sequence number, so two transactions built from it at once collide. Instances borrow channel accounts from a table in Postgres, one settlement at a time each. The channels are derived from the main key, and the main account pays every fee.
- **A doubled payment settles once.** The second request gets `duplicate_settlement`, so a merchant never hears "paid" twice for one payment.
- **Nobody is told "failed" about a payment that may have landed** (`lib/settle.ts`). The hash is stored before broadcast, so another instance can finish the job.
- **`lib/networks.ts` is the only place addresses live.** Guards, docs, `/assets` and scripts all read it.

```
lib/
  networks.ts          networks and allowed tokens
  chain.ts             RPC clients, keys, balances, reading payloads, asset checks
  facilitator.ts       one x402 facilitator per network, settlement, logging hooks
  settle.ts            one settlement, start to finish
  coordinator.ts       state shared by all instances: channels, claims, counters
  facilitator-http.ts  request parsing shared by /verify and /settle
  guards.ts            allowlist, minimum, rate limits, balance floor, mainnet switch
  bazaar.ts            the directory: registration, live checks, listing
  db.ts, schema.ts     Neon access, tables, payment log
  redact.ts            scrubs error text before it is stored or returned
app/(facilitator)/     the x402 API at the bare origin
app/api/               JSON for the website
content/docs/          documentation (MDX)
scripts/               setup-testnet, setup-channels, approve, verify-assets, smoke, tests
```

## API

| Route | What it does |
| --- | --- |
| `POST /verify` | Checks a payment. Read-only. |
| `POST /settle` | Submits the payment and pays the fee. |
| `GET /supported` | Networks, schemes and our signing accounts. |
| `GET /assets` | Allowed tokens, with contract and issuer. |
| `GET /health` | Spendable XLM, parallel settlements, ledger. `503` when degraded. |
| `GET /api/logs`, `GET /api/stats` | The payment log and totals. |
| `GET /discovery/resources`, `/discovery/search` | The x402 Bazaar: verified endpoints. |
| `POST /discovery/register` | A merchant registers endpoints, signed by its pay-to key. |

Request and response shapes, and every error code: [content/docs/api-reference.mdx](content/docs/api-reference.mdx).

## Configuration

The ones that matter most ([all of them](content/docs/self-host.mdx)):

| Variable | Notes |
| --- | --- |
| `FACILITATOR_PRIVATE_KEY` | Required. Pays every fee. Starts with `S`. |
| `DATABASE_URL` | Required in production. Neon Postgres (no other host). |
| `CHANNEL_COUNT` | How many settlements can run at once. Create them with `pnpm setup-channels`. |
| `ADMIN_CONTACT` | Shown to a merchant over the daily limit. |
| `CLIENT_IP_HEADER` | The header your proxy overwrites with the caller's address. `x-forwarded-for` by default. |
| `MAINNET_ENABLED` | `false` by default. Must be exactly `true` to settle real USDC. |
| `RPC_URL_MAINNET` | Required for real mainnet traffic. A paid provider. |

**Limits:** 55 settlements a second for the whole service, and 1,000 a day per merchant. `pnpm approve <address> <per day>` raises one merchant's. There is no total daily budget: the most anyone can make you spend is the XLM in the fee account.

**Deploying:** on Vercel with Neon, in five steps: [content/docs/self-host.mdx](content/docs/self-host.mdx#deploying-to-vercel).

## Testing

```bash
pnpm typecheck
pnpm test            # no network needed
pnpm test:db         # the settlement flow against DATABASE_URL
pnpm verify-assets   # both live networks
pnpm smoke           # a real payment against a running server
pnpm smoke --parallel=3
```

`pnpm smoke` asserts that the payer's USDC fell by exactly the amount, that its XLM did not change by a single stroop, that the merchant received exactly the amount, that we paid the fee, and that tampered, doubled and replayed payments are refused.

## License

Apache-2.0. Not affiliated with or endorsed by the Stellar Development Foundation, Circle, Coinbase, or the x402 Foundation.
