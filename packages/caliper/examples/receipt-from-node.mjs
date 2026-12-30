// A trade's receipt read from a node you choose. Read-only: nothing is sent or signed.
//
//   node packages/caliper/examples/receipt-from-node.mjs <transaction hash> [node url]
//
// A node that keeps old state (an archive node) can also show a seller's seat time and a referrer's
// share at the trade's block. Without old state those inputs come back as "unknown", never as a guess.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, http } from "viem";
import { buildTradeReceipt, listTrades } from "@bnbench/caliper";
import { captureTrade, chainPoolLookup, networkOf, setsFromDeployment } from "@bnbench/caliper/node";

const txHash = process.argv[2];
const rpc = process.argv[3] ?? "https://bsc-dataseed.bnbchain.org";
if (!txHash) {
  console.error("usage: receipt-from-node.mjs <transaction hash> [node url]");
  process.exit(2);
}

// Where BNBench's contracts are on BNB Smart Chain (chain 56).
const deployment = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/deployments/56.json", import.meta.url)), "utf8"));
const sets = setsFromDeployment(deployment);
const client = createPublicClient({ transport: http(rpc) });

// 1. Capture: the receipt, its block, and each traded coin's launch terms, all from your node.
const capture = await captureTrade(client, { network: networkOf(deployment.chainId), txHash, sets, pool: chainPoolLookup(client, sets) });

// 2. Build: a pure function of the capture. One transaction can hold several trades.
for (const trade of listTrades(capture)) {
  const receipt = buildTradeReceipt(capture, trade.logIndex);
  console.log(`${receipt.isBuy ? "Buy" : "Sell"} of ${receipt.symbol} (log ${trade.logIndex}), block ${receipt.block.blockNumber}`);
  for (const row of receipt.rows) {
    console.log(`  ${row.destination.padEnd(9)} expected ${String(row.expected?.raw ?? "?").padStart(16)}  observed ${String(row.observed?.raw ?? "?").padStart(16)}  ${row.result}`);
  }
  const open = receipt.checks.filter((c) => c.result !== "pass" && c.result !== "not_applicable");
  console.log(open.length ? open.map((c) => `  ${c.result}: ${c.claim}`).join("\n") : "  every check passed");
}
