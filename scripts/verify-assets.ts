/**
 * Proves every allowlisted asset in lib/networks.ts against the chain: the
 * contract address must be the one Circle's issuer produces on that network, and
 * the deployed contract must report the symbol and decimals we compute with.
 *
 * Read-only, needs no keys. Exits non-zero on any mismatch.
 */

import { checkAllAssets } from "../lib/chain";
import { NETWORKS } from "../lib/networks";

const checks = await checkAllAssets();

for (const { net, asset, derivedAddress, onChainSymbol, onChainDecimals } of checks) {
  const verdict = (ok: boolean, otherwise: string) => (ok ? "ok" : `MISMATCH (${otherwise})`);
  console.log(`\n${NETWORKS[net].name}  ${asset.symbol}  ${asset.address}`);
  console.log(`  issuer    ${verdict(derivedAddress === asset.address, `issuer produces ${derivedAddress}`)}`);
  console.log(`  symbol    ${verdict(onChainSymbol === asset.symbol, `chain says ${onChainSymbol}`)}`);
  console.log(`  decimals  ${verdict(onChainDecimals === asset.decimals, `chain says ${onChainDecimals}`)}`);
}

const bad = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - bad}/${checks.length} assets verified.`);
if (bad > 0) {
  console.error("Fix lib/networks.ts before deploying.");
  process.exit(1);
}
