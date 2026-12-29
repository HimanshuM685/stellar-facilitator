/**
 * Sets how many settlements a merchant may have per day, on each network.
 *
 *   pnpm approve <merchant address> <settlements per day>
 *   pnpm approve <merchant address> default
 *   pnpm approve                        lists everyone approved
 *
 * Takes effect at once. 0 blocks the merchant.
 */

import { isStellarAddress } from "../lib/chain";
import { db, ensureSchema } from "../lib/db";

const [payTo, value] = process.argv.slice(2);
await ensureSchema();

if (payTo) {
  if (!isStellarAddress(payTo)) throw new Error("The first argument must be a merchant's Stellar address (G… or C…).");
  if (value === "default") {
    await db().query(`delete from stellar_merchant_limits where pay_to = $1`, [payTo]);
  } else {
    if (!/^\d{1,9}$/.test(value ?? "")) throw new Error("The second argument must be a whole number, or `default`.");
    await db().query(
      `insert into stellar_merchant_limits (pay_to, daily_limit) values ($1, $2)
       on conflict (pay_to) do update set daily_limit = excluded.daily_limit, updated_at = now()`,
      [payTo, Number(value)],
    );
  }
}

const rows = (await db().query(`select pay_to, daily_limit from stellar_merchant_limits order by updated_at desc`)) as {
  pay_to: string;
  daily_limit: number;
}[];
for (const row of rows) console.log(`${row.pay_to}  ${row.daily_limit} per day`);
if (rows.length === 0) console.log("No merchant has an approved limit; everyone has the default.");
