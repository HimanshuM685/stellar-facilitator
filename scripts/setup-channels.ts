/**
 * Creates the channel accounts that CHANNEL_COUNT asks for. Each one lets one more
 * settlement run at the same time.
 *
 *   pnpm setup-channels --network=testnet          shows what it would create
 *   pnpm setup-channels --network=testnet --yes    creates them
 *
 * They are derived from FACILITATOR_PRIVATE_KEY, so there are no keys to store.
 * The main account sends each one 1 XLM, the minimum an account must hold. Accounts
 * that already exist are skipped, so it is safe to run again after raising the count.
 */

import { BASE_FEE, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { existingAccounts, facilitatorKeys, rpcFor, spendableXlm } from "../lib/chain";
import { isNetworkKey, NETWORKS, type NetworkKey } from "../lib/networks";
import { formatUnits, parseUnits, XLM_DECIMALS } from "../lib/units";

/** The most operations one transaction may hold. */
const PER_TX = 100;
const STARTING_BALANCE = "1";

export async function createChannels(net: NetworkKey, confirmed: boolean): Promise<void> {
  const { payer, sources, secrets } = facilitatorKeys();
  if (sources.includes(payer)) {
    console.log("CHANNEL_COUNT is not set, so there are no channels to create.");
    return;
  }
  const existing = await existingAccounts(net, sources);
  const missing = sources.filter((a) => !existing.has(a));
  console.log(`${NETWORKS[net].name}: ${existing.size} of ${sources.length} channel accounts exist.`);
  if (missing.length === 0) return;

  const cost = parseUnits(STARTING_BALANCE, XLM_DECIMALS) * BigInt(missing.length);
  const spendable = await spendableXlm(net, payer);
  console.log(
    `Creating ${missing.length} takes ${formatUnits(cost, XLM_DECIMALS)} XLM plus fees from ${payer}, ` +
      `which can spend ${formatUnits(spendable, XLM_DECIMALS)} XLM.`,
  );
  if (spendable <= cost) throw new Error("The main account does not hold enough XLM.");
  if (!confirmed) {
    console.log("Nothing sent. Add --yes to create them.");
    return;
  }

  const server = rpcFor(net);
  const main = Keypair.fromSecret(secrets.get(payer)!);
  for (let i = 0; i < missing.length; i += PER_TX) {
    const batch = missing.slice(i, i + PER_TX);
    const builder = new TransactionBuilder(await server.getAccount(payer), {
      fee: String(Number(BASE_FEE) * 10),
      networkPassphrase: NETWORKS[net].passphrase,
    }).setTimeout(60);
    for (const destination of batch) {
      builder.addOperation(Operation.createAccount({ destination, startingBalance: STARTING_BALANCE }));
    }
    const tx = builder.build();
    tx.sign(main);
    const { hash, status } = await server.sendTransaction(tx);
    if (status !== "PENDING") throw new Error(`Transaction was not accepted: ${status}`);
    const result = await server.pollTransaction(hash, { attempts: 60 });
    if (result.status !== "SUCCESS") throw new Error(`Transaction ${hash} ended as ${result.status}`);
    console.log(`Created ${batch.length} (${hash})`);
  }
}

if (process.argv[1]?.endsWith("setup-channels.ts")) {
  const network = process.argv.find((a) => a.startsWith("--network="))?.split("=")[1];
  if (!isNetworkKey(network)) throw new Error("Pass --network=testnet or --network=mainnet");
  await createChannels(network, process.argv.includes("--yes"));
}
