// The general check for any token on BNB Smart Chain, from a node you choose.
//
//   node examples/general-check.mjs <token address> [node url]
//
// It reads the token's owner and proxy slots, looks for known function names in its code, asks the
// node to simulate one small buy, transfer and sell, and reads where the pool's liquidity token sits.
// Read-only: nothing is sent or signed. The answers are observations, not a verdict, and there is no score.
import { createPublicClient, http } from "viem";
import { buildGeneral } from "@bnbench/caliper";
import { captureGeneral, networkOf } from "@bnbench/caliper/node";

const token = process.argv[2] ?? "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82"; // Cake
const client = createPublicClient({ transport: http(process.argv[3] ?? "https://bsc-dataseed.bnbchain.org") });

const capture = await captureGeneral(client, { network: networkOf(await client.getChainId()), token });
if (capture.code === null) {
  console.log(`There is no contract at ${capture.token}.`);
  process.exit(1);
}
const report = buildGeneral(capture);

console.log(`${report.basics.name} (${report.basics.symbol}) at block ${report.asOf.blockNumber}`);
for (const o of report.observations) console.log(`${o.answer.padEnd(14)} ${o.question}\n               ${o.detail}`);
console.log(`digest ${report.digest}`);
