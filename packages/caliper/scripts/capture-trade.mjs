#!/usr/bin/env node
// Capture one real trade's public inputs into a fixture file.
//   BSC_RPC_URL=... node scripts/capture-trade.mjs <deployments.json> <txHash> <out.json>
// Read-only: at most five node calls for the trade plus two per pool for its terms.
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http } from "viem";
import { canonicalPretty } from "../dist/index.js";
import { captureTrade, chainPoolLookup, networkOf, setsFromDeployment } from "../dist/node/index.js";

const [depFile, txHash, out] = process.argv.slice(2);
if (!depFile || !txHash || !out || !process.env.BSC_RPC_URL) {
  console.error("usage: BSC_RPC_URL=... capture-trade.mjs <deployments.json> <txHash> <out.json>");
  process.exit(2);
}
const dep = JSON.parse(readFileSync(depFile, "utf8"));
const client = createPublicClient({ transport: http(process.env.BSC_RPC_URL) });
const sets = setsFromDeployment(dep);
const cap = await captureTrade(client, { network: networkOf(dep.chainId), txHash, sets, pool: chainPoolLookup(client, sets) });
writeFileSync(out, canonicalPretty(cap));
console.log(`${out}: block ${cap.block.blockNumber} ${cap.block.blockHash}, ${cap.receipt.logs.length} logs, pools ${Object.keys(cap.pools).join(", ")}`);
