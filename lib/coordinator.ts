/**
 * State that every server instance must agree on: which source account is in use,
 * which payments are being settled, and how many settlements a merchant has had.
 *
 * A Stellar account has one sequence number, and every transaction consumes the
 * next one, so each source account carries one settlement at a time. With
 * DATABASE_URL set the state is in Postgres and any number of instances can share
 * the same key. Without it the state is in memory, which is right for exactly one
 * process, so a Vercel production deployment refuses to settle that way.
 *
 * Every Postgres operation is a single statement, because the Neon HTTP driver
 * has no session to hold a transaction open in.
 */

import { createHash, randomUUID } from "node:crypto";
import { existingAccounts } from "./chain";
import { db, ensureSchema } from "./db";
import type { NetworkKey } from "./networks";

/** Every source account stayed busy for the whole wait. Nothing was broadcast. */
export class SettleBusyError extends Error {
  constructor() {
    super("All settlement accounts are busy.");
    this.name = "SettleBusyError";
  }
}

/** The shared state cannot be reached. Settling without it could collide, so we refuse. */
export class StoreUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "StoreUnavailableError";
  }
}

/**
 * What an earlier attempt at the same payment left behind.
 *  - "new"          ours to settle
 *  - "duplicate"    being settled, or already answered
 *  - "unconfirmed"  broadcast, but nobody was told how it ended
 */
export type Claim = { state: "new" } | { state: "duplicate" } | { state: "unconfirmed"; txHash: string; expired: boolean };

type Status = "active" | "sent" | "unconfirmed" | "done";

/** Claimed but not yet broadcast. Longer than verifying plus the longest queue wait. */
const ACTIVE_SECONDS = 120;
/** Kept this long after broadcast, so a late retry still learns the outcome. */
const KEEP_SECONDS = 86_400;
/** A "sent" claim older than this belongs to an instance that died: see SETTLE_DEADLINE_MS. */
const ORPHAN_SECONDS = 300;
/** Initial lease; extended to the transaction's own expiry when it is signed. */
const LEASE_SECONDS = 60;
/** Allowance for ledger time and our clock disagreeing. */
const CLOCK_MARGIN_SECONDS = 60;

export interface Store {
  /** Claims a payment. `fingerprint` ties a retry to the same merchant, asset and amount. */
  claim(key: string, fingerprint: string, token: string): Promise<Claim>;
  /**
   * Records the hash just before broadcast and holds the source account until
   * that transaction can no longer land. False if either is no longer ours, in
   * which case it must not be sent.
   */
  markSent(key: string, net: NetworkKey, address: string, token: string, txHash: string, validUntil: number): Promise<boolean>;
  /** "done" and "unconfirmed" are remembered; null frees the payment for a retry. */
  finish(key: string, token: string, status: "done" | "unconfirmed" | null): Promise<void>;
  /** Takes over an unconfirmed payment. Only one caller ever gets true. */
  resolve(key: string, txHash: string, status: "done" | null): Promise<boolean>;
  /** The free source account that has rested longest, or null. */
  lease(net: NetworkKey, sources: string[], token: string): Promise<string | null>;
  release(net: NetworkKey, address: string, token: string, restSeconds: number): Promise<void>;
  /** Counts one against `limit`, or returns false without counting. */
  count(key: string, limit: number, ttlSeconds: number): Promise<boolean>;
  uncount(key: string): Promise<void>;
  /** A merchant's approved daily number, if an administrator set one. */
  merchantLimit(payTo: string): Promise<number | null>;
  /** Source accounts that exist on-chain, and how many are free now. */
  capacity(net: NetworkKey, sources: string[]): Promise<{ total: number; free: number }>;
}

/* ------------------------------------------------------------------ *
 * Postgres
 * ------------------------------------------------------------------ */

/** Channels seen to exist, so the check runs once per process rather than per settlement. */
const registered = new Map<NetworkKey, Promise<void>>();

/**
 * Adds the source accounts that exist on-chain to the lease table. Accounts not
 * created yet are left out, so raising CHANNEL_COUNT before running
 * `pnpm setup-channels` cannot hand out an account that does not exist.
 */
function registerChannels(net: NetworkKey, sources: string[]): Promise<void> {
  let ready = registered.get(net);
  if (!ready) {
    ready = (async () => {
      const rows = await query<{ address: string }>(
        `select address from stellar_channels where network = $1 and address = any($2::text[])`,
        [net, sources],
      );
      const known = new Set(rows.map((r) => r.address));
      const missing = sources.filter((a) => !known.has(a));
      if (missing.length === 0) return;
      const found = [...(await existingAccounts(net, missing))];
      if (found.length > 0) {
        await query(
          `insert into stellar_channels (network, address) select $1, unnest($2::text[]) on conflict do nothing`,
          [net, found],
        );
      }
      // Look again in a minute, in case the rest are created while we run.
      if (found.length < missing.length) setTimeout(() => registered.delete(net), 60_000).unref?.();
    })().catch((error) => {
      registered.delete(net);
      throw error;
    });
    registered.set(net, ready);
  }
  return ready;
}

async function query<T>(sql: string, params: unknown[]): Promise<T[]> {
  try {
    await ensureSchema();
    return (await db().query(sql, params)) as T[];
  } catch (error) {
    throw new StoreUnavailableError((error as Error).message);
  }
}

export const postgresStore: Store = {
  async claim(key, fingerprint, token) {
    const won = await query(
      `insert into stellar_claims (key, fingerprint, token, status, expires_at)
       values ($1, $2, $3, 'active', now() + make_interval(secs => $4))
       on conflict (key) do update set
         fingerprint = excluded.fingerprint, token = excluded.token, status = 'active',
         tx_hash = null, valid_until = null, updated_at = now(), expires_at = excluded.expires_at
       where stellar_claims.expires_at < now()
       returning key`,
      [key, fingerprint, token, ACTIVE_SECONDS],
    );
    if (won.length > 0) return { state: "new" };

    const [row] = await query<{ tx_hash: string; expired: boolean }>(
      `select tx_hash, valid_until + make_interval(secs => $3) < now() as expired
         from stellar_claims
        where key = $1 and fingerprint = $2 and tx_hash is not null
          and (status = 'unconfirmed' or (status = 'sent' and updated_at < now() - make_interval(secs => $4)))`,
      [key, fingerprint, CLOCK_MARGIN_SECONDS, ORPHAN_SECONDS],
    );
    return row ? { state: "unconfirmed", txHash: row.tx_hash, expired: row.expired } : { state: "duplicate" };
  },

  async markSent(key, net, address, token, txHash, validUntil) {
    const rows = await query(
      `with held as (
         update stellar_channels set leased_until = to_timestamp($6) + make_interval(secs => $7)
          where network = $2 and address = $3 and token = $4 and leased_until > now()
         returning address
       )
       update stellar_claims set status = 'sent', tx_hash = $5, valid_until = to_timestamp($6),
              updated_at = now(), expires_at = now() + make_interval(secs => $8)
        where key = $1 and token = $4 and exists (select 1 from held)
       returning key`,
      [key, net, address, token, txHash, validUntil, CLOCK_MARGIN_SECONDS, KEEP_SECONDS],
    );
    return rows.length > 0;
  },

  async finish(key, token, status) {
    if (status === null) await query(`delete from stellar_claims where key = $1 and token = $2`, [key, token]);
    else {
      await query(
        `update stellar_claims set status = $3, updated_at = now(), expires_at = now() + make_interval(secs => $4)
          where key = $1 and token = $2`,
        [key, token, status, KEEP_SECONDS],
      );
    }
  },

  async resolve(key, txHash, status) {
    const open = `key = $1 and tx_hash = $2 and status in ('sent', 'unconfirmed')`;
    const rows =
      status === null
        ? await query(`delete from stellar_claims where ${open} returning key`, [key, txHash])
        : await query(`update stellar_claims set status = 'done', updated_at = now() where ${open} returning key`, [key, txHash]);
    return rows.length > 0;
  },

  async lease(net, sources, token) {
    await registerChannels(net, sources);
    const [row] = await query<{ address: string }>(
      `update stellar_channels set token = $3, leased_until = now() + make_interval(secs => $4)
        where network = $1 and address = (
          select address from stellar_channels
           where network = $1 and address = any($2::text[]) and leased_until <= now()
           order by leased_until limit 1 for update skip locked)
       returning address`,
      [net, sources, token, LEASE_SECONDS],
    );
    return row?.address ?? null;
  },

  async release(net, address, token, restSeconds) {
    await query(
      `update stellar_channels set token = null, leased_until = now() + make_interval(secs => $4)
        where network = $1 and address = $2 and token = $3`,
      [net, address, token, restSeconds],
    );
  },

  async count(key, limit, ttlSeconds) {
    if (limit <= 0) return false;
    const rows = await query(
      `insert into stellar_counters as c (key, count, expires_at)
       values ($1, 1, now() + make_interval(secs => $3))
       on conflict (key) do update set count = c.count + 1 where c.count < $2
       returning count`,
      [key, limit, ttlSeconds],
    );
    return rows.length > 0;
  },

  async uncount(key) {
    await query(`update stellar_counters set count = count - 1 where key = $1 and count > 0`, [key]);
  },

  async merchantLimit(payTo) {
    const [row] = await query<{ daily_limit: number }>(
      `select daily_limit from stellar_merchant_limits where pay_to = $1`,
      [payTo],
    );
    return row ? Number(row.daily_limit) : null;
  },

  async capacity(net, sources) {
    await registerChannels(net, sources);
    const [row] = await query<{ total: number; free: number }>(
      `select count(*)::int as total, (count(*) filter (where leased_until <= now()))::int as free
         from stellar_channels where network = $1 and address = any($2::text[])`,
      [net, sources],
    );
    return { total: Number(row?.total ?? 0), free: Number(row?.free ?? 0) };
  },
};

/** Drops rows nothing will read again. Cheap, and safe to run from any instance. */
export async function sweep(): Promise<void> {
  if (store() !== postgresStore) return;
  await query(`delete from stellar_claims where expires_at < now()`, []);
  await query(`delete from stellar_counters where expires_at < now()`, []);
}

/* ------------------------------------------------------------------ *
 * Memory: one process, for local development and tests
 * ------------------------------------------------------------------ */

export function memoryStore(now: () => number = () => Date.now() / 1000): Store {
  type Row = { fingerprint: string; token: string; status: Status; txHash?: string; validUntil?: number; updated: number; expires: number };
  const claims = new Map<string, Row>();
  const leases = new Map<string, { token: string | null; until: number }>();
  const counters = new Map<string, { count: number; expires: number }>();
  const expire = (map: Map<string, { expires: number }>) => {
    if (map.size > 10_000) for (const [key, row] of map) if (row.expires < now()) map.delete(key);
  };

  return {
    async claim(key, fingerprint, token) {
      expire(claims);
      const row = claims.get(key);
      if (!row || row.expires < now()) {
        claims.set(key, { fingerprint, token, status: "active", updated: now(), expires: now() + ACTIVE_SECONDS });
        return { state: "new" };
      }
      const orphaned = row.status === "sent" && row.updated < now() - ORPHAN_SECONDS;
      if (row.fingerprint === fingerprint && row.txHash && (row.status === "unconfirmed" || orphaned)) {
        return { state: "unconfirmed", txHash: row.txHash, expired: row.validUntil! + CLOCK_MARGIN_SECONDS < now() };
      }
      return { state: "duplicate" };
    },
    async markSent(key, net, address, token, txHash, validUntil) {
      const row = claims.get(key);
      const lease = leases.get(`${net}:${address}`);
      if (row?.token !== token || lease?.token !== token || lease.until <= now()) return false;
      lease.until = validUntil + CLOCK_MARGIN_SECONDS;
      Object.assign(row, { status: "sent", txHash, validUntil, updated: now(), expires: now() + KEEP_SECONDS });
      return true;
    },
    async finish(key, token, status) {
      const row = claims.get(key);
      if (row?.token !== token) return;
      if (status === null) claims.delete(key);
      else Object.assign(row, { status, updated: now(), expires: now() + KEEP_SECONDS });
    },
    async resolve(key, txHash, status) {
      const row = claims.get(key);
      if (row?.txHash !== txHash || (row.status !== "sent" && row.status !== "unconfirmed")) return false;
      if (status === null) claims.delete(key);
      else row.status = status;
      return true;
    },
    async lease(net, sources, token) {
      const until = (address: string) => leases.get(`${net}:${address}`)?.until ?? 0;
      const address = sources.filter((a) => until(a) <= now()).sort((a, b) => until(a) - until(b))[0];
      if (!address) return null;
      leases.set(`${net}:${address}`, { token, until: now() + LEASE_SECONDS });
      return address;
    },
    async release(net, address, token, restSeconds) {
      const lease = leases.get(`${net}:${address}`);
      if (lease?.token === token) leases.set(`${net}:${address}`, { token: null, until: now() + restSeconds });
    },
    async count(key, limit, ttlSeconds) {
      expire(counters);
      if (limit <= 0) return false;
      const row = counters.get(key) ?? { count: 0, expires: now() + ttlSeconds };
      if (row.count >= limit) return false;
      row.count += 1;
      counters.set(key, row);
      return true;
    },
    async uncount(key) {
      const row = counters.get(key);
      if (row && row.count > 0) row.count -= 1;
    },
    async merchantLimit() {
      return null;
    },
    async capacity(net, sources) {
      return { total: sources.length, free: sources.filter((a) => (leases.get(`${net}:${a}`)?.until ?? 0) <= now()).length };
    },
  };
}

/* ------------------------------------------------------------------ *
 * Shared helpers
 * ------------------------------------------------------------------ */

const memory = memoryStore();

/** Why this deployment must not settle, or null when it may. */
export const storeProblem = (env: Record<string, string | undefined> = process.env): string | null =>
  !env.DATABASE_URL && env.VERCEL_ENV === "production"
    ? "DATABASE_URL is not set. Instances cannot coordinate settlements without it."
    : null;

export function store(): Store {
  const problem = storeProblem();
  if (problem) throw new StoreUnavailableError(problem);
  return process.env.DATABASE_URL ? postgresStore : memory;
}

export const newToken = (): string => randomUUID();

/** Hashed, so authorizations and nonces never reach the database. */
export const digest = (...parts: string[]): string => createHash("sha256").update(parts.join("\n")).digest("hex");

/** Waits for a free source account. Throws `SettleBusyError` when none frees up in time. */
export async function acquire(
  from: Store,
  net: NetworkKey,
  sources: string[],
  token: string,
  maxWaitMs: number,
): Promise<string> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const address = await from.lease(net, sources, token);
    if (address) return address;
    // Jitter, so instances waiting together do not ask together.
    const pause = 250 + Math.random() * 250;
    if (Date.now() + pause > deadline) throw new SettleBusyError();
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
