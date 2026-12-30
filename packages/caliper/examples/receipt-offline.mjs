// A trade's receipt from recorded public inputs: no node, no network.
//
//   node packages/caliper/examples/receipt-offline.mjs [trade-capture.json]
//
// A trade capture is the transaction's receipt, logs and block as a node returned them. The default
// file is a real mainnet sell recorded in this repository; a file from "Download inputs" on a receipt
// page works the same way.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildTradeReceipt, digestOf } from "@bnbench/caliper";

const file = process.argv[2] ?? fileURLToPath(new URL("../fixtures/trade-set2-sell-sitter.json", import.meta.url));
const capture = JSON.parse(readFileSync(file, "utf8"));

// Expected amounts come from the rules and the pool's launch terms; observed amounts come from the
// logs of other contracts in the same transaction. The receipt puts them side by side.
const receipt = buildTradeReceipt(capture);

console.log(`${receipt.isBuy ? "Buy" : "Sell"} of ${receipt.symbol}, transaction ${receipt.txHash}, block ${receipt.block.blockNumber}`);
for (const row of receipt.rows) {
  console.log(`  ${row.destination.padEnd(9)} expected ${String(row.expected?.raw ?? "?").padStart(16)}  observed ${String(row.observed?.raw ?? "?").padStart(16)}  ${row.result}`);
}
for (const check of receipt.checks) {
  if (check.result !== "pass") console.log(`  ${check.result}: ${check.claim}${check.reason ? " (" + check.reason + ")" : ""}`);
}
// The digest names the receipt: the same inputs always give the same one.
console.log(`digest ${digestOf(receipt)}`);
