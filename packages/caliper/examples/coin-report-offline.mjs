// A whole coin report from recorded public inputs: no node, no network.
//
//   node packages/caliper/examples/coin-report-offline.mjs [coin-56-set1-bnbench|coin-56-set2-bnbench|coin-56-set2-fine]
//
// A coin capture holds what a node returned about one coin at one block: its launch transaction, the
// code at each contract's address, contract reads, and the figures for the Bitcoin side. Here it is put
// together from this repository's recorded mainnet coins; "Download inputs" on a report page gives the
// same thing as one file.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildReport, digestOf } from "@bnbench/caliper";
import { loadEvidence, loadReferences } from "@bnbench/caliper/node";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const read = (p) => JSON.parse(readFileSync(here(p), "utf8"));

const coin = read(`../fixtures/${process.argv[2] ?? "coin-56-set2-bnbench"}.json`);
// The launchpad, hook, vault, router, bridge and pool manager are the same for every coin of a set, so
// their recorded code is kept once.
const addresses = new Set([coin.set.launchpad, coin.set.hook, coin.set.feeVault, coin.set.router, coin.set.bridge, coin.set.poolManager]);
const capture = {
  ...coin,
  code: [...coin.code, ...read("../fixtures/contracts-56.json").filter((c) => addresses.has(c.address))],
  references: loadReferences(), // what each contract's code should be, built from contracts/
  evidence: loadEvidence(here("../../../proofs")), // the proof manifest, after its digests were checked
};

const report = buildReport(capture);

console.log(`${report.coin.symbol} on ${report.network.name}, contract set ${report.coin.contractSet}, rules ${report.rulesetId}`);
const count = {};
for (const check of report.checks) count[`${check.section} / ${check.method} / ${check.result}`] = (count[`${check.section} / ${check.method} / ${check.result}`] ?? 0) + 1;
for (const [k, n] of Object.entries(count).sort()) console.log(`  ${String(n).padStart(3)}  ${k}`);
for (const check of report.checks) {
  if (check.result !== "pass" && check.result !== "not_applicable") console.log(`  ${check.result}: ${check.id}: ${check.reason ?? check.claim}`);
}
console.log(`digest ${digestOf(report)}`);
