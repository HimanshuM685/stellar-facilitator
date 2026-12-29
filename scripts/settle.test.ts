/**
 * Checks on the settlement flow and the state instances share.
 *
 *   pnpm test                    in memory, no network
 *   pnpm test:db                 the same checks against DATABASE_URL
 *
 * The database run uses made-up addresses and removes its own rows.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SettleResponse } from "@x402/core/types";
import { acquire, digest, memoryStore, newToken, postgresStore, SettleBusyError, storeProblem, type Store } from "../lib/coordinator";
import { db, ensureSchema } from "../lib/db";
import { RateLimitedError } from "../lib/guards";
import { runSettlement, type Payment, type SettleDeps, type TxOutcome } from "../lib/settle";

const useDb = process.argv.includes("--db");
const run = randomUUID();
const net = "testnet" as const;
const SOURCES = Array.from({ length: 5 }, (_, i) => `test-${run}-${i}`);
const seconds = () => Math.floor(Date.now() / 1000);

let clock = 0;
const store: Store = useDb ? postgresStore : memoryStore(() => Date.now() / 1000 + clock);
/** Makes a claim look `by` seconds older. */
const age = async (key: string, by: number) => {
  if (!useDb) clock += by;
  else await db().query(`update stellar_claims set updated_at = updated_at - make_interval(secs => $2) where key = $1`, [key, by]);
};
if (useDb) {
  await ensureSchema();
  // Registered by hand: these addresses do not exist on-chain.
  await db().query(`insert into stellar_channels (network, address) select $1, unnest($2::text[])`, [net, SOURCES]);
}

let passed = 0;
async function check(name: string, test: () => Promise<void> | void) {
  await test();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const cleanUp = async () => {
  if (!useDb) return;
  await db().query(`delete from stellar_channels where address like $1`, [`test-${run}-%`]);
  await db().query(`delete from stellar_counters where key like $1`, [`test-${run}-%`]);
  await db().query(`delete from stellar_claims where key = any($1::text[])`, [claimed]);
};
const claimed: string[] = [];

/* ── Shared state ─────────────────────────────────────────────────────── */

try {
  await check("200 simultaneous requests never share a source account", async () => {
    const got = await Promise.all(Array.from({ length: 200 }, async () => {
      const token = newToken();
      return { token, address: await store.lease(net, SOURCES, token) };
    }));
    const held = got.filter((g) => g.address);
    assert.equal(new Set(held.map((g) => g.address)).size, held.length, "one account was handed out twice");
    assert.ok(held.length > 0 && held.length <= SOURCES.length);
    // Losing a race for a row is allowed to return nothing; asking again gets the rest.
    while (held.length < SOURCES.length) {
      const token = newToken();
      const address = await store.lease(net, SOURCES, token);
      assert.ok(address && !held.some((h) => h.address === address));
      held.push({ token, address });
    }
    assert.equal(await store.lease(net, SOURCES, newToken()), null);
    assert.deepEqual(await store.capacity(net, SOURCES), { total: 5, free: 0 });

    await store.release(net, held[0]!.address!, "someone else", 0);
    assert.equal((await store.capacity(net, SOURCES)).free, 0, "only the holder may release");
    await assert.rejects(acquire(store, net, SOURCES, newToken(), 300), SettleBusyError);
    for (const h of held) await store.release(net, h.address!, h.token, 0);
    assert.equal((await store.capacity(net, SOURCES)).free, 5);
  });

  await check("one of many simultaneous claims wins", async () => {
    const key = digest(run, "claims");
    claimed.push(key);
    const results = await Promise.all(Array.from({ length: 50 }, () => store.claim(key, "f", newToken())));
    assert.equal(results.filter((r) => r.state === "new").length, 1);
    assert.equal(results.filter((r) => r.state === "duplicate").length, 49);
  });

  await check("a counter stops exactly at its limit, and can be given back", async () => {
    const key = `test-${run}-count`;
    const results = await Promise.all(Array.from({ length: 40 }, () => store.count(key, 25, 60)));
    assert.equal(results.filter(Boolean).length, 25);
    await store.uncount(key);
    assert.equal(await store.count(key, 25, 60), true);
    assert.equal(await store.count(key, 25, 60), false);
    assert.equal(await store.count(key, 26, 60), true, "a raised limit takes effect at once");
    assert.equal(await store.count(`test-${run}-blocked`, 0, 60), false, "a limit of 0 blocks");
  });

  /* ── The settlement flow ──────────────────────────────────────────────── */

  const network = "stellar:testnet" as const;
  const HASH = "ab".repeat(32);
  let serial = 0;
  let reserved = 0;
  const payment = (change: Partial<Payment> = {}): Payment => {
    const p: Payment = { net, network, id: `${run}:${(serial += 1)}`, payer: "PAYER", payTo: "SHOP", asset: "USDC", amount: "1", ...change };
    claimed.push(digest(net, p.id));
    return p;
  };
  const paid: SettleResponse = { success: true, transaction: HASH, network, payer: "PAYER" };
  const failed = (errorReason: string, transaction = ""): SettleResponse => ({ success: false, errorReason, transaction, network });
  const deps = (change: Partial<SettleDeps> = {}): SettleDeps => ({
    store,
    sources: SOURCES,
    verify: async () => ({ isValid: true, payer: "PAYER" }),
    reserve: async () => ((reserved += 1), async () => void (reserved -= 1)),
    submit: async (_, onSigned) => (await onSigned(HASH, seconds() + 60), paid),
    lookUp: async () => "unknown" as TxOutcome,
    deadlineMs: 5_000,
    maxWaitMs: 1_000,
    prepareMs: 3_000,
    ...change,
  });
  const now = () => seconds() + clock;
  const free = async () => (await store.capacity(net, SOURCES)).free;
  /** Runs `settle` and returns what it answered plus what it counted. */
  const outcome = async (p: Payment, change: Partial<SettleDeps> = {}) => {
    const before = reserved;
    const { result, sent } = await runSettlement(deps(change), p);
    return { ok: result.success, reason: result.errorReason, tx: result.transaction, sent, counted: reserved - before };
  };

  await check("a payment settles once, and a repeat is refused", async () => {
    const p = payment();
    assert.deepEqual(await outcome(p), { ok: true, reason: undefined, tx: HASH, sent: true, counted: 1 });
    assert.equal((await outcome(p)).reason, "duplicate_settlement");
    assert.equal(await free(), 5);
  });

  await check("a payment sent twenty times at once settles once", async () => {
    const p = payment();
    const all = await Promise.all(Array.from({ length: 20 }, () => outcome(p)));
    assert.equal(all.filter((r) => r.ok).length, 1);
    assert.equal(all.filter((r) => r.reason === "duplicate_settlement").length, 19);
  });

  await check("nothing broadcast is counted, held or remembered", async () => {
    const p = payment();
    const invalid = await outcome(p, { verify: async () => ({ isValid: false, invalidReason: "bad" }) });
    assert.deepEqual(invalid, { ok: false, reason: "bad", tx: "", sent: false, counted: 0 });
    const unsigned = await outcome(p, { submit: async () => failed("settle_exact_stellar_transaction_signing_failed") });
    assert.deepEqual([unsigned.sent, unsigned.counted], [false, 0]);
    await assert.rejects(
      runSettlement(deps({ reserve: async () => { throw new RateLimitedError("daily_limit_reached", "", 1); } }), p),
      RateLimitedError,
    );
    assert.equal(await free(), 5);
    assert.equal((await outcome(p)).ok, true, "the same payment can still be settled");
  });

  await check("a refused submission is retried from another account", async () => {
    const used: string[] = [];
    const result = await outcome(payment(), {
      submit: async (address, onSigned) => {
        used.push(address);
        await onSigned(HASH, seconds() + 60);
        return used.length < 3 ? failed("settle_exact_stellar_transaction_submission_failed") : paid;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(new Set(used).size, 3);
    assert.equal(await free(), 3, "the refused accounts rest");
  });
  // Bring the resting accounts back.
  if (useDb) await db().query(`update stellar_channels set leased_until = now() where address = any($1::text[])`, [SOURCES]);
  else clock += 11;

  await check("an RPC that stalls or fails before sending is tried again", async () => {
    let tries = 0;
    const result = await outcome(payment(), {
      prepareMs: 200,
      submit: async (_, onSigned) => {
        tries += 1;
        if (tries === 1) return new Promise<SettleResponse>(() => {});
        if (tries === 2) return failed("unexpected_settle_error");
        await onSigned(HASH, now() + 60);
        return paid;
      },
    });
    assert.deepEqual([result.ok, tries], [true, 3]);
    await assert.rejects(outcome(payment(), { prepareMs: 100, verify: () => new Promise(() => {}) }), /too long/);
    assert.equal(await free(), 5);
  });

  const unconfirm = async (validUntil: number) => {
    const p = payment();
    const result = await outcome(p, {
      submit: async (_, onSigned) => (await onSigned(HASH, validUntil), failed("unexpected_settle_error")),
    });
    assert.deepEqual(result, { ok: false, reason: "settlement_unconfirmed", tx: HASH, sent: true, counted: 1 });
    return p;
  };
  await check("an unconfirmed payment keeps its account, and a retry learns the result once", async () => {
    const p = await unconfirm(now() + 60);
    assert.equal(await free(), 4, "its sequence number is still in doubt");
    assert.equal((await outcome(p)).reason, "settlement_unconfirmed");
    assert.equal((await outcome({ ...p, payTo: "OTHER SHOP" }, { lookUp: async () => "success" })).reason, "duplicate_settlement",
      "one payment must not be shown to a second merchant as theirs");

    const retries = await Promise.all(Array.from({ length: 10 }, () => outcome(p, { lookUp: async () => "success" })));
    assert.equal(retries.filter((r) => r.ok && r.tx === HASH).length, 1);
    assert.equal(retries.filter((r) => r.reason === "duplicate_settlement").length, 9);
  });

  await check("an unconfirmed payment that can no longer land may be settled again", async () => {
    const alive = await unconfirm(now() + 60);
    assert.equal((await outcome(alive, { lookUp: async () => "missing" })).reason, "settlement_unconfirmed", "it may still land");
    const dead = await unconfirm(now() - 120);
    assert.equal((await outcome(dead, { lookUp: async () => "missing" })).ok, true);
  });

  await check("a payment left behind by a dead instance is recovered", async () => {
    const p = payment();
    const key = digest(net, p.id);
    const token = newToken();
    assert.equal((await store.claim(key, digest(p.payTo, p.asset, p.amount), token)).state, "new");
    const address = await acquire(store, net, SOURCES, token, 1_000);
    assert.equal(await store.markSent(key, net, address, token, HASH, now() + 30), true);
    assert.equal((await outcome(p, { lookUp: async () => "success" })).reason, "duplicate_settlement", "it may still be running");
    await age(key, 301);
    assert.equal((await outcome(p, { lookUp: async () => "success" })).ok, true);
  });

  await check("the deadline is kept, and nothing is sent after it", async () => {
    const p = payment();
    const started = Date.now();
    let late: Promise<unknown> = Promise.resolve();
    const result = await outcome(p, {
      deadlineMs: 1_200,
      submit: (_, onSigned) => {
        const work = (async () => {
          await new Promise((r) => setTimeout(r, 2_000));
          await onSigned(HASH, now() + 60); // must throw
          return paid;
        })();
        late = work.then(() => "sent", () => "stopped");
        return work;
      },
    });
    assert.ok(Date.now() - started < 2_000, "answered late");
    assert.deepEqual([result.ok, result.tx, result.sent, result.counted], [false, "", false, 0]);
    assert.equal(await late, "stopped");

    const slow = await outcome(payment(), {
      deadlineMs: 800,
      submit: async (_, onSigned) => (await onSigned(HASH, now() + 60), new Promise<SettleResponse>(() => {})),
    });
    assert.deepEqual([slow.reason, slow.tx, slow.sent], ["settlement_unconfirmed", HASH, true]);
  });

  await check("a lost lease stops the transaction from being sent", async () => {
    const token = newToken();
    const key = digest(run, "lost");
    claimed.push(key);
    await store.claim(key, "f", token);
    assert.equal(await store.markSent(key, net, SOURCES[0]!, token, HASH, now() + 60), false);
  });

  await check("production without a database refuses to settle", () => {
    assert.ok(storeProblem({ VERCEL_ENV: "production" }));
    assert.equal(storeProblem({ VERCEL_ENV: "production", DATABASE_URL: "x" }), null);
    assert.equal(storeProblem({}), null);
  });
} finally {
  await cleanUp();
}

console.log(`\n${passed} checks passed${useDb ? " against the database" : ""}.`);
