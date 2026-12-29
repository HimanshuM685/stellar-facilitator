/**
 * Checks on the refusal logic — the code that decides whether we spend money.
 *
 * Runs without a database or RPC: every case here is decided before `preflight`
 * reaches the signer balance read, which is itself part of what is being asserted
 * (cheap checks first, so a rejected request costs nothing).
 *
 *   pnpm test
 */

import assert from "node:assert/strict";
import {
  Account,
  Address,
  authorizeInvocation,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

// Set before importing lib/guards — its `config` is read from env at module load.
process.env.MIN_AMOUNT_BASE_UNITS = "100000";
process.env.MAINNET_ENABLED = "false";
process.env.RATE_LIMIT_IP_PER_MIN = "3";
process.env.RATE_LIMIT_PAYER_PER_MIN = "2";
process.env.RATE_LIMIT_PAYTO_PER_MIN = "1000";
process.env.RATE_LIMIT_GLOBAL_PER_MIN = "1000";

const { preflight, limitParties, RateLimitedError, resetRateLimits, clientIp, readConfig } = await import("../lib/guards");
const { NETWORKS, findAsset } = await import("../lib/networks");
const { safeErrorMessage } = await import("../lib/redact");

const USDC_TESTNET = NETWORKS.testnet.assets.find((a) => a.symbol === "USDC")!;
const USDC_MAINNET = NETWORKS.mainnet.assets.find((a) => a.symbol === "USDC")!;
const owner = Keypair.random();
const stranger = Keypair.random();
const MERCHANT = owner.publicKey();
const MERCHANT_B = stranger.publicKey();
const UNKNOWN_ASSET = Address.contract(Buffer.alloc(32, 7)).toString();

const base = {
  net: "testnet" as const,
  phase: "verify" as const,
  ip: "203.0.113.1",
  scheme: "exact",
  network: NETWORKS.testnet.caip2,
  asset: USDC_TESTNET.address,
  amount: "100000",
  payTo: MERCHANT,
};

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`  ok  ${name}`);
}

resetRateLimits();

await check("a well-formed testnet payment passes", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.1" });
  assert.equal(result.kind, "ok");
  assert.equal(result.kind === "ok" && result.asset.symbol, "USDC");
});

// Stellar addresses are case-sensitive base32. Lower-casing one, as EVM code
// habitually does, does not normalise it, it destroys it.
await check("a re-cased asset address is not the same address", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.2", asset: USDC_TESTNET.address.toLowerCase() });
  assert.equal(result.kind === "reject" && result.reason, "unsupported_asset");
});

await check("an unknown asset is rejected", async () => {
  const result = await preflight({
    ...base,
    ip: "198.51.100.3",
    asset: UNKNOWN_ASSET,
  });
  assert.equal(result.kind, "reject");
  assert.equal(result.kind === "reject" && result.reason, "unsupported_asset");
});

await check("USDC is the only asset served, on both networks", () => {
  assert.deepEqual(NETWORKS.testnet.assets.map((a) => a.symbol), ["USDC"]);
  assert.deepEqual(NETWORKS.mainnet.assets.map((a) => a.symbol), ["USDC"]);
});

await check("mainnet USDC is allowlisted and passes verify", async () => {
  const result = await preflight({
    ...base,
    net: "mainnet",
    ip: "198.51.100.40",
    network: NETWORKS.mainnet.caip2,
    asset: USDC_MAINNET.address,
  });
  assert.equal(result.kind, "ok");
  assert.equal(result.kind === "ok" && result.asset.symbol, "USDC");
});

await check("a testnet asset on mainnet, or a testnet network claim, is rejected", async () => {
  const wrongAsset = await preflight({
    ...base,
    net: "mainnet",
    ip: "198.51.100.41",
    network: NETWORKS.mainnet.caip2,
    asset: USDC_TESTNET.address,
  });
  assert.equal(wrongAsset.kind === "reject" && wrongAsset.reason, "unsupported_asset");

  const wrongNetwork = await preflight({ ...base, net: "mainnet", ip: "198.51.100.41", asset: USDC_MAINNET.address });
  assert.equal(wrongNetwork.kind === "reject" && wrongNetwork.reason, "unsupported_network");
});

await check("an address that is not allowlisted is rejected on mainnet too", async () => {
  const result = await preflight({
    ...base,
    net: "mainnet",
    ip: "198.51.100.42",
    network: NETWORKS.mainnet.caip2,
    asset: UNKNOWN_ASSET,
  });
  assert.equal(result.kind === "reject" && result.reason, "unsupported_asset");
  assert.equal(findAsset("mainnet", UNKNOWN_ASSET), undefined);
});

await check("a mismatched network identifier is rejected", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.5", network: "eip155:8453" });
  assert.equal(result.kind, "reject");
  assert.equal(result.kind === "reject" && result.reason, "unsupported_network");
});

await check("a scheme other than exact is rejected", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.6", scheme: "upto" });
  assert.equal(result.kind, "reject");
  assert.equal(result.kind === "reject" && result.reason, "unsupported_scheme");
});

await check("dust below the floor is rejected", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.7", amount: "99999" });
  assert.equal(result.kind, "reject");
  assert.equal(result.kind === "reject" && result.reason, "amount_below_minimum");
});

await check("exactly the floor is accepted", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.8", amount: "100000" });
  assert.equal(result.kind, "ok");
});

await check("a non-integer amount is rejected", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.9", amount: "0.01" });
  assert.equal(result.kind, "reject");
  assert.equal(result.kind === "reject" && result.reason, "invalid_amount");
});

await check("the per-IP rate limit trips and sets Retry-After", async () => {
  resetRateLimits();
  const ip = "198.51.100.10";
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await preflight({ ...base, ip })).kind, "ok", `request ${i + 1} should pass`);
  }
  const limited = await preflight({ ...base, ip });
  assert.equal(limited.kind, "http");
  assert.equal(limited.kind === "http" && limited.status, 429);
  assert.equal(limited.kind === "http" && limited.reason, "rate_limited");
  assert.ok(limited.kind === "http" && (limited.retryAfter ?? 0) > 0);
});

await check("rate limits are per IP, not global", async () => {
  const result = await preflight({ ...base, ip: "198.51.100.11" });
  assert.equal(result.kind, "ok");
});

// No FACILITATOR_SECRET_KEY in this run, so the signer cannot be read. Settle
// must refuse with a clear 503 rather than throw.
// Counted only after a payment verifies. Counting claimed addresses in preflight
// let anyone use up a chosen payer's or merchant's limit.
await check("payer and merchant limits are separate from preflight", async () => {
  resetRateLimits();
  const payer = Keypair.random().publicKey();
  limitParties(payer, MERCHANT);
  limitParties(payer, MERCHANT);
  assert.throws(() => limitParties(payer, MERCHANT), RateLimitedError);
  limitParties(Keypair.random().publicKey(), MERCHANT);
  assert.equal((await preflight({ ...base, ip: "198.51.100.70" })).kind, "ok");
});

await check("requests refused per IP do not use up the global limit", async () => {
  resetRateLimits();
  for (let i = 0; i < 1100; i += 1) await preflight({ ...base, ip: "198.51.100.71" });
  assert.equal((await preflight({ ...base, ip: "198.51.100.72" })).kind, "ok");
});

/** A payload shaped like a real client's: one `transfer` call with a signed auth entry. */
async function signedPayload(payer: Keypair, payTo: string) {
  const { passphrase } = NETWORKS.testnet;
  const contract = new Contract(USDC_TESTNET.address);
  const args = [
    nativeToScVal(payer.publicKey(), { type: "address" }),
    nativeToScVal(payTo, { type: "address" }),
    nativeToScVal("100000", { type: "i128" }),
  ];
  const call = new xdr.InvokeContractArgs({
    contractAddress: contract.address().toScAddress(),
    functionName: "transfer",
    args,
  });
  const auth = await authorizeInvocation({
    signer: payer,
    validUntilLedgerSeq: 1_000,
    invocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
    networkPassphrase: passphrase,
  });
  const tx = new TransactionBuilder(new Account(payer.publicKey(), "1"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(
      Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [auth] }),
    )
    .setTimeout(60)
    .build();
  return { payload: { transaction: tx.toXdr() } };
}

const { readAuthorization, readKeys } = await import("../lib/chain");

await check("the payer and nonce are read out of a signed payload", async () => {
  const payer = Keypair.random();
  const first = readAuthorization("testnet", await signedPayload(payer, MERCHANT));
  assert.equal(first?.payer, payer.publicKey());
  assert.match(first!.nonce, /^-?\d+$/);

  const second = readAuthorization("testnet", await signedPayload(payer, MERCHANT));
  assert.notEqual(first!.nonce, second?.nonce, "each authorization has its own nonce");
});

await check("a payload with no usable payer is not bucketed under a junk key", () => {
  for (const junk of [{}, null, { payload: {} }, { payload: { transaction: 7 } }, { payload: { transaction: "AAAA" } }]) {
    assert.equal(readAuthorization("testnet", junk), undefined, JSON.stringify(junk));
  }
});

await check("signer keys are parsed strictly and never echoed", () => {
  const [main, a, b] = [Keypair.random(), Keypair.random(), Keypair.random()];

  const single = readKeys({ FACILITATOR_SECRET_KEY: ` "${main.secret()}" `, CHANNEL_SECRET_KEYS: "" });
  assert.equal(single.payer, main.publicKey());
  assert.deepEqual(single.sources, [main.publicKey()], "without channels the fee payer is its own source");

  const pooled = readKeys({
    FACILITATOR_SECRET_KEY: main.secret(),
    CHANNEL_SECRET_KEYS: `${a.secret()}, ${b.secret()},${a.secret()},`,
  });
  assert.deepEqual(pooled.sources, [a.publicKey(), b.publicKey()], "channels are trimmed and deduplicated");

  assert.throws(() => readKeys({}), /is not set/);
  const typo = `${main.secret().slice(0, -1)}!`;
  assert.throws(
    () => readKeys({ FACILITATOR_SECRET_KEY: typo }),
    (error: Error) => !error.message.includes(typo.slice(0, 20)),
    "the message must not contain the key",
  );
});

// ── Settlement queue ──────────────────────────────────────────────────────
const { InFlight, SettleBusyError, SignerPool } = await import("../lib/settle-queue");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

await check("no source account ever carries two settlements at once", async () => {
  const pool = new SignerPool(["A", "B"], 1_000);
  const active = new Set<string>();
  let peak = 0;
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      pool.run(async (address) => {
        assert.ok(!active.has(address), `${address} was handed out twice`);
        active.add(address);
        peak = Math.max(peak, active.size);
        await sleep(3);
        active.delete(address);
        if (i === 4) throw new Error("boom");
      }).catch((error: Error) => assert.equal(error.message, "boom")),
    ),
  );
  assert.equal(peak, 2, "both accounts should be used in parallel");
});

await check("a full queue gives up, and recovers", async () => {
  const pool = new SignerPool(["A"], 10);
  const slow = pool.run(() => sleep(40));
  await assert.rejects(pool.run(async () => "never"), SettleBusyError);
  await slow;
  assert.equal(await pool.run(async (address) => address), "A", "a timed-out waiter must not swallow the account");
});

await check("one authorization cannot be settled twice at once", async () => {
  const inFlight = new InFlight(10);
  assert.equal(inFlight.claim("k"), true);
  assert.equal(inFlight.claim("k"), false);
  inFlight.release("k", false);
  assert.equal(inFlight.claim("k"), true, "a failed settlement may be retried at once");
  inFlight.release("k", true);
  assert.equal(inFlight.claim("k"), false, "a settled one is held briefly");
  await sleep(25);
  assert.equal(inFlight.claim("k"), true, "and then forgotten; the chain refuses it from here");
});

await check("amounts convert exactly, without floats", async () => {
  const { formatUnits, parseUnits } = await import("../lib/units");
  assert.equal(formatUnits(100_000n, 7), "0.01");
  assert.equal(formatUnits(0n, 7), "0");
  assert.equal(formatUnits(-15_000_000n, 7), "-1.5");
  assert.equal(formatUnits(9_007_199_254_740_993n, 7), "900719925.4740993");
  assert.equal(parseUnits("0.0000001", 7), 1n);
  assert.equal(parseUnits("12", 7), 120_000_000n);
  for (const bad of ["", "-1", "1e3", ".5", "1.", "0.00000001", "abc"]) assert.throws(() => parseUnits(bad, 7), bad);
});

// A blank line in a .env — RATE_LIMIT_IP_PER_MIN= — used to read as Number(""),
// which is 0, which `hit()` treats as "no limit". The dust floor went the same
// way via BigInt("").
await check("blank or unusable environment values fall back instead of disabling a guard", () => {
  const blank = readConfig({
    RATE_LIMIT_IP_PER_MIN: "",
    RATE_LIMIT_GLOBAL_PER_MIN: "   ",
    MIN_AMOUNT_BASE_UNITS: "",
    MAX_SETTLE_FEE_STROOPS: "",
    INCLUSION_FEE_STROOPS: "",
    MIN_SIGNER_BALANCE_XLM: "",
  });
  assert.equal(blank.rateLimit.ip, 120);
  assert.equal(blank.rateLimit.global, 1200);
  assert.equal(blank.minAmountBaseUnits, 100_000n);
  assert.equal(blank.maxSettleFeeStroops, 50_000);
  assert.equal(blank.inclusionFeeStroops, 1_000);
  assert.ok(blank.minSignerBalanceStroops > 0n);

  const junk = readConfig({
    RATE_LIMIT_IP_PER_MIN: "abc",
    RATE_LIMIT_PAYER_PER_MIN: "-5",
    MIN_AMOUNT_BASE_UNITS: "0.01",
    MAX_SETTLE_FEE_STROOPS: "0",
    MIN_SIGNER_BALANCE_XLM: "not-a-number",
  });
  assert.equal(junk.rateLimit.ip, 120);
  assert.equal(junk.rateLimit.payer, 30, "a negative limit must not read as off");
  assert.equal(junk.minAmountBaseUnits, 100_000n);
  assert.equal(junk.maxSettleFeeStroops, 50_000, "a zero ceiling would reject every payment");
  assert.equal(junk.minSignerBalanceStroops, readConfig({}).minSignerBalanceStroops);

  // An explicit 0 is a deliberate "off" and is still honoured.
  assert.equal(readConfig({ RATE_LIMIT_IP_PER_MIN: "0" }).rateLimit.ip, 0);
});

// With the floor configurable down to 0, nothing else was left to reject a
// zero or negative amount.
await check("a non-positive amount is rejected whatever the floor is set to", async () => {
  resetRateLimits();
  for (const amount of ["0", "-100000"]) {
    const result = await preflight({ ...base, ip: "198.51.100.80", amount });
    assert.equal(result.kind, "reject", `${amount} should be rejected`);
    assert.equal(result.kind === "reject" && result.reason, "invalid_amount");
  }
});

await check("settle refuses when the signer is unavailable", async () => {
  resetRateLimits();
  const result = await preflight({ ...base, phase: "settle", ip: "198.51.100.20" });
  assert.equal(result.kind, "http");
  assert.equal(result.kind === "http" && result.status, 503);
  assert.equal(result.kind === "http" && result.reason, "signer_unavailable");
});

await check("client IP comes only from the one trusted header", () => {
  const spoofed = new Headers({ "x-forwarded-for": "70.0.0.1, 10.0.0.1", "x-vercel-forwarded-for": "1.2.3.4", "x-real-ip": "1.2.3.5" });
  assert.equal(clientIp(spoofed, "x-forwarded-for"), "70.0.0.1");
  assert.equal(clientIp(new Headers({ "x-real-ip": "1.2.3.5" }), "x-forwarded-for"), "unknown");
  assert.equal(readConfig({}).clientIpHeader, "x-forwarded-for");
  assert.equal(readConfig({ VERCEL: "1" }).clientIpHeader, "x-vercel-forwarded-for");
  assert.equal(readConfig({ VERCEL: "1", CLIENT_IP_HEADER: "cf-connecting-ip" }).clientIpHeader, "cf-connecting-ip");
});

const { parseFacilitatorRequest } = await import("../lib/facilitator-http");
const { publicResource } = await import("../lib/facilitator");

await check("requests that could hold a source account for long are refused", async () => {
  const paymentPayload = await signedPayload(owner, MERCHANT_B);
  const requirements = {
    scheme: "exact", network: NETWORKS.testnet.caip2, asset: USDC_TESTNET.address, amount: "100000", payTo: MERCHANT_B, maxTimeoutSeconds: 60,
  };
  const status = async (change: object, payload: object = paymentPayload) => {
    const body = JSON.stringify({ paymentPayload: payload, paymentRequirements: { ...requirements, ...change } });
    const parsed = await parseFacilitatorRequest(new Request("https://f.example/settle", { method: "POST", body }) as never);
    return "error" in parsed ? parsed.error.status : 200;
  };
  for (const ok of [{}, { maxTimeoutSeconds: 10 }, { maxTimeoutSeconds: 300 }, { maxTimeoutSeconds: undefined }]) assert.equal(await status(ok), 200);
  for (const maxTimeoutSeconds of [0, 9, 301, 100000, 60.5, "60"]) assert.equal(await status({ maxTimeoutSeconds }), 400, String(maxTimeoutSeconds));
  assert.equal(await status({ payTo: "not an address" }), 400);

  const { passphrase } = NETWORKS.testnet;
  const original = new Transaction(paymentPayload.payload.transaction, passphrase);
  const bounded = new TransactionBuilder(new Account(MERCHANT, "1"), { fee: "100", networkPassphrase: passphrase, ledgerbounds: { minLedger: 0, maxLedger: 5 } })
    .addOperation(Operation.invokeHostFunction(original.operations[0] as never))
    .setTimeout(60)
    .build();
  assert.equal(await status({}, { payload: { transaction: bounded.toXdr() } }), 400, "ledger bounds");
});

await check("the public log never holds a query string", () => {
  assert.equal(publicResource("https://api.example/lookup?email=a@b.c&token=x#y"), "https://api.example/lookup");
  assert.equal(publicResource(`https://api.example/${"a".repeat(900)}`)?.length, 500);
  assert.equal(publicResource(undefined), null);
});

await check("only a Neon host is accepted as the database", async () => {
  const { db } = await import("../lib/db");
  const before = process.env.DATABASE_URL;
  for (const host of ["db.provider.example", "neon.tech.evil.example"]) {
    process.env.DATABASE_URL = `postgres://u:p@${host}/d`;
    assert.throws(() => db(), /must be a Neon database/);
  }
  if (before === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = before;
});

// Settlement failures land in the payment log, which /api/logs serves publicly.
// A raw SDK error can carry the RPC URL and the payer's signed XDR.
await check("error text is redacted before it can be stored or published", async () => {
  const { transaction } = (await signedPayload(owner, MERCHANT_B)).payload;
  const secret = Keypair.random().secret();
  const safe = safeErrorMessage(
    new Error(`Request failed.\n\nURL: https://rpc.example.io/v1/API_KEY\nbody: {"transaction":"${transaction}"}\nkey ${secret}`),
  );
  assert.ok(!safe.includes("API_KEY") && !safe.includes("rpc.example.io"), "RPC URL survived redaction");
  assert.ok(!safe.includes(transaction.slice(0, 60)), "signed XDR survived redaction");
  assert.ok(!safe.includes(secret), "a secret key survived redaction");
  assert.ok(safe.includes("<url>") && safe.includes("<blob>") && safe.includes("<secret>"), "redaction markers missing");
  assert.ok(!safe.includes("\n"), "newlines not collapsed");
  assert.ok(safeErrorMessage("x ".repeat(500)).length <= 300, "redacted message not length-capped");

  // Short, non-sensitive text should survive intact and readable, addresses included.
  assert.equal(safeErrorMessage(new Error(`no trustline for ${MERCHANT}`)), `no trustline for ${MERCHANT}`);
  assert.equal(safeErrorMessage("plain string"), "plain string");
});

// Timestamps alone are not unique; the cursor carries the id to break ties.
await check("log cursor splits timestamp and id, and accepts a bare timestamp", async () => {
  const { parseCursor } = await import("../lib/db");
  assert.deepEqual(parseCursor("2026-11-06 12:00:00.123456+00_42"), {
    ts: "2026-11-06 12:00:00.123456+00",
    id: "42",
  });
  assert.deepEqual(parseCursor("2026-11-06T12:00:00.123Z"), { ts: "2026-11-06T12:00:00.123Z", id: null });
  assert.deepEqual(parseCursor("x_1; drop table"), { ts: "x_1; drop table", id: null });
});

// ── Bazaar ────────────────────────────────────────────────────────────────
// We fetch URLs that strangers hand us, so the refusal rules are tested hard.
const bazaar = await import("../lib/bazaar");

await check("bazaar refuses private, loopback and metadata addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(bazaar.isPublicIp(ip), false, `${ip} should be private`);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
    assert.equal(bazaar.isPublicIp(ip), true, `${ip} should be public`);
  }
});

await check("bazaar only calls public https endpoints", async () => {
  for (const url of ["http://example.com/x402", "https://localhost/x402", "https://127.0.0.1/x402", "https://user:pw@example.com/", "not a url"]) {
    assert.ok("error" in (await bazaar.safeTarget(url)), `${url} should be refused`);
  }
});

await check("bazaar lists an endpoint only when its 402 pays the claimed address", () => {
  const paymentRequired = {
    x402Version: 2,
    resource: { url: "https://acme.example/x402/top-up" },
    accepts: [{ scheme: "exact", network: NETWORKS.testnet.caip2, asset: USDC_TESTNET.address, amount: "100000", payTo: MERCHANT, maxTimeoutSeconds: 60, extra: {} }],
  } as unknown as Parameters<typeof bazaar.matchPayTo>[0];

  assert.equal(bazaar.matchPayTo(paymentRequired, MERCHANT).status, "verified");
  assert.equal(bazaar.matchPayTo(paymentRequired, MERCHANT_B).status, "mismatch");

  // Right address, but on a chain we do not serve: not ours to list.
  const base = { ...paymentRequired, accepts: [{ ...paymentRequired.accepts[0]!, network: "eip155:8453" }] };
  assert.equal(bazaar.matchPayTo(base as typeof paymentRequired, MERCHANT).status, "mismatch");
});

await check("a listing keeps only the offers that pay the verified address", () => {
  const offer = { scheme: "exact", network: NETWORKS.testnet.caip2, asset: USDC_TESTNET.address, amount: "100000", payTo: MERCHANT };
  const check = (...accepts: object[]) => bazaar.matchPayTo({ x402Version: 2, accepts } as never, MERCHANT);
  const mainnet = { ...offer, network: NETWORKS.mainnet.caip2, asset: USDC_MAINNET.address };
  const result = check({ ...offer, payTo: MERCHANT_B }, offer, mainnet, { ...offer, amount: '1" }] } }); evil(); //' });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.paymentRequired?.accepts, [offer, mainnet]);
  for (const bad of [{ asset: UNKNOWN_ASSET }, { scheme: "upto" }, { amount: "1.5" }]) {
    assert.equal(check({ ...offer, ...bad }).status, "mismatch", JSON.stringify(bad));
  }
});

await check("a website is accepted only on the origin of a verified endpoint", () => {
  assert.equal(bazaar.provenWebsite("https://acme.example", ["https://acme.example/x402"]), "https://acme.example");
  assert.equal(bazaar.provenWebsite("https://circle.com", ["https://attacker.example/x402"]), "");
  assert.equal(bazaar.provenWebsite("https://acme.example", []), "");
});

await check("bazaar registration input is validated", () => {
  const signed = { issuedAt: new Date().toISOString(), signature: Buffer.alloc(64, 7).toString("base64") };
  assert.ok("error" in bazaar.parseRegistration({ payTo: "nope", endpoints: ["https://a.example/x"], ...signed }));
  assert.ok("error" in bazaar.parseRegistration({ payTo: MERCHANT, endpoints: [], ...signed }));
  assert.ok("error" in bazaar.parseRegistration({ payTo: MERCHANT, endpoints: Array(26).fill("https://a.example/x"), ...signed }));
  const ok = bazaar.parseRegistration({
    payTo: MERCHANT,
    name: "Acme",
    website: "https://acme.example/about",
    endpoints: ["https://acme.example/x402/top-up", { url: "https://acme.example/x402/report", method: "post" }],
    ...signed,
  });
  assert.ok("input" in ok);
  assert.equal(ok.input.website, "https://acme.example");
  assert.equal(ok.input.payTo, MERCHANT, "the address must survive with its case intact");
  const contract = bazaar.parseRegistration({ payTo: USDC_TESTNET.address, endpoints: ["https://a.example/x"], ...signed });
  assert.ok("error" in contract && /G… account/.test(contract.error), "a contract cannot sign a registration");
  assert.deepEqual(ok.input.endpoints[1], { url: "https://acme.example/x402/report", method: "POST" });
});

// `new URL()` normalises the host, so a dotted-quad regex never saw the hex form
// of an IPv4-mapped address. ::ffff:7f00:1 is 127.0.0.1 and ::ffff:a9fe:a9fe is
// the cloud metadata service.
await check("bazaar refuses every spelling of an IPv4-mapped or tunnelled address", () => {
  for (const ip of [
    "::ffff:7f00:1",
    "::FFFF:A9FE:A9FE",
    "::ffff:0a00:0001",
    "::ffff:ac10:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "2001:0:1234::1",
    "::",
    "not-an-ip",
  ]) {
    assert.equal(bazaar.isPublicIp(ip), false, `${ip} should be refused`);
  }
  assert.equal(bazaar.isPublicIp("2a00:1450:4001:800::200e"), true);
});

await check("bazaar refuses a route template, which could never answer a 402", async () => {
  assert.equal(bazaar.isTemplatedUrl(new URL("https://acme.example/items/{id}")), true);
  assert.equal(bazaar.isTemplatedUrl(new URL("https://acme.example/items/%7Bid%7D")), true);
  assert.equal(bazaar.isTemplatedUrl(new URL("https://acme.example/items/42")), false);
  assert.ok("error" in (await bazaar.safeTarget("https://acme.example/items/{id}")));
});

// The verbs we are willing to aim at a stranger's URL are limited to the two a
// paid x402 route actually uses. Refused here with a reason; refused for good at
// the probe itself, which is where every other caller goes through.
await check("bazaar will not be asked to send a mutating request", () => {
  const proof = { issuedAt: new Date().toISOString(), signature: Buffer.alloc(64, 7).toString("base64") };
  for (const method of ["DELETE", "PUT", "PATCH"]) {
    assert.ok(
      "error" in bazaar.parseRegistration({ payTo: MERCHANT, endpoints: [{ url: "https://a.example/x", method }], ...proof }),
      `${method} should be refused`,
    );
  }
  assert.ok("input" in bazaar.parseRegistration({ payTo: MERCHANT, endpoints: [{ url: "https://a.example/x", method: "post" }], ...proof }));
});

// The hijack this closes: name a competitor's endpoint, claim your own address,
// and their verified listing is re-pointed and reset to pending.
await check("a verified listing cannot be claimed by another pay-to", () => {
  const verified = { pay_to: MERCHANT, status: "verified" as const };
  assert.equal(bazaar.mayClaim(verified, MERCHANT_B), false);
  assert.equal(bazaar.mayClaim(verified, MERCHANT), true, "the owner may still refresh its own row");
  assert.equal(bazaar.mayClaim(undefined, MERCHANT_B), true, "a new endpoint is anyone's to register");
  for (const status of ["pending", "mismatch", "unreachable"] as const) {
    assert.equal(bazaar.mayClaim({ pay_to: MERCHANT, status }, MERCHANT_B), true, `${status} is not owned`);
  }
});

// One timeout used to delist a live merchant, and the daily sweep only looked at
// verified rows, so it was never retried.
await check("a transient failure is retried; a verdict is not", () => {
  for (const detail of ["timed out after 5s", "request failed", "expected HTTP 402, got 503"]) {
    assert.equal(bazaar.isTransientFailure({ status: "unreachable", detail }), true, detail);
  }
  for (const detail of ["expected HTTP 402, got 404", "402 has no PAYMENT-REQUIRED header", "only https:// endpoints can be listed"]) {
    assert.equal(bazaar.isTransientFailure({ status: "unreachable", detail }), false, detail);
  }
  assert.equal(bazaar.isTransientFailure({ status: "mismatch", detail: "timed out after 5s" }), false);
});

// A probe verb was clamped only in `parseRegistration`, so a settlement payload
// could still put DELETE/PUT on a stranger's URL from our IP — and the hourly
// sweep would replay a stored row's verb forever. Enforced at the chokepoint now.
await check("a mutating verb never reaches a stranger's URL", async () => {
  assert.deepEqual([...bazaar.PROBE_METHODS], ["GET", "POST"]);
  for (const method of ["DELETE", "PUT", "PATCH", "delete"]) {
    const result = await bazaar.verifyEndpoint("https://example.com/x402", method, MERCHANT);
    assert.equal(result.status, "unreachable", method);
    assert.match(result.detail, /not probed/, `${method} must be refused before any fetch`);
  }
});

// The central hole the Bazaar had: the 402 we probe is served by a host the
// caller chose, so its PAYMENT-REQUIRED header proves nothing about who holds
// the address. Anyone with an HTTPS host could claim any merchant's listing and
// rewrite their card. Now the registration has to be signed by the pay-to key.
const registration = {
  payTo: owner.publicKey(),
  name: "Acme",
  website: "https://acme.example",
  issuedAt: new Date().toISOString(),
  endpoints: [{ url: "https://acme.example/x402", method: "GET" }],
};

await check("a registration must be signed by the pay-to it claims", async () => {
  const message = bazaar.registrationMessage(registration);
  const signature = Buffer.from(owner.signMessage(message)).toString("base64");
  assert.deepEqual(await bazaar.verifyRegistrationSignature({ ...registration, signature }), { ok: true });

  const forged = Buffer.from(stranger.signMessage(message)).toString("base64");
  const rejected = await bazaar.verifyRegistrationSignature({ ...registration, signature: forged });
  assert.ok("error" in rejected, "a stranger's signature must not prove this address");

  const garbage = await bazaar.verifyRegistrationSignature({ ...registration, signature: "dead" });
  assert.ok("error" in garbage, "a malformed signature must be refused, not thrown on");
});

// Profile text is the hijack that matters: name and website are what a merchant
// card shows, so a captured signature must not be replayable with new ones.
await check("the signed text covers every field a registration writes", async () => {
  const base = bazaar.registrationMessage(registration);
  for (const change of [
    { name: "Not Acme" },
    { website: "https://phish.example" },
    { payTo: stranger.publicKey() },
    { endpoints: [{ url: "https://acme.example/other", method: "GET" }] },
    { endpoints: [{ url: "https://acme.example/x402", method: "POST" }] },
    { issuedAt: new Date(Date.now() - 1000).toISOString() },
  ]) {
    assert.notEqual(bazaar.registrationMessage({ ...registration, ...change }), base, JSON.stringify(change));
  }
});

await check("a signed registration goes stale", () => {
  const now = Date.now();
  assert.equal(bazaar.isFreshRegistration(new Date(now).toISOString(), now), true);
  assert.equal(bazaar.isFreshRegistration(new Date(now - 9 * 60_000).toISOString(), now), true);
  assert.equal(bazaar.isFreshRegistration(new Date(now - 11 * 60_000).toISOString(), now), false, "too old");
  assert.equal(bazaar.isFreshRegistration(new Date(now + 5 * 60_000).toISOString(), now), false, "too far ahead");
  assert.equal(bazaar.isFreshRegistration("not a date", now), false);
});

await check("a registration without proof is refused before anything is probed", () => {
  const body = {
    payTo: owner.publicKey(),
    endpoints: ["https://acme.example/x402"],
    issuedAt: registration.issuedAt,
    signature: Buffer.alloc(64, 7).toString("base64"),
  };
  assert.ok("input" in bazaar.parseRegistration(body));
  for (const [field, value] of [["signature", undefined], ["signature", "not base64"], ["issuedAt", undefined], ["issuedAt", "whenever"]] as const) {
    const result = bazaar.parseRegistration({ ...body, [field]: value });
    assert.ok("error" in result, `${field}=${value} must be refused`);
  }
});

console.log(`\n${passed} checks passed.`);
