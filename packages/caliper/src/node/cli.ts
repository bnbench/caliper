#!/usr/bin/env node
/**
 * caliper: rebuild and recheck reports without BNBench's servers.
 *
 * Offline, from captured public inputs (a file downloaded from the site or made by `capture`):
 *   caliper report  <capture.json>                 rebuild a coin report, print it
 *   caliper trade   <trade-capture.json> [--log N] rebuild a trade receipt, print it
 *   caliper compare <report.json> <capture.json>   rebuild and compare, field by field
 *   caliper vectors <fees.json>                    run the fee rules on the proof vectors
 *   caliper bundle  <proofs dir>                   check the proof manifest's digests
 *
 * Live, against a node you choose (read-only calls; nothing is sent or signed):
 *   caliper recheck <capture.json> --rpc <url>     read the same transactions, code and blocks again
 *                                                         from your node and compare them with the capture
 *   caliper recheck-trade <txHash> --rpc <url> --deployments <file> [--log N]
 *                                                         build a trade receipt from your node alone
 *   caliper check <token> --rpc <url> [--out report.json] [--capture capture.json]
 *                                                         the general check, for any token on BNB Smart
 *                                                         Chain: owner, proxy, functions named in the
 *                                                         code, one simulated buy, transfer and sell,
 *                                                         and where the pool's liquidity token sits
 *   caliper general <general-capture.json>         rebuild a general check from its capture, offline
 *
 * `compare` proves only that a report follows from its inputs. Whether the inputs are true is what
 * `recheck` asks your own node. Numbers that came from BNBench's index (the Bitcoin side) are listed by
 * `recheck` as not rechecked: check those on a Bitcoin explorer.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, keccak256, type PublicClient } from "viem";
import { canonicalJson, canonicalPretty } from "../canonical.js";
import type { CoinCapture, TradeCapture } from "../capture.js";
import { buildReport } from "../report.js";
import { runVector, type FeeVector } from "../rules.js";
import { buildTradeReceipt, listTrades } from "../trade.js";
import { loadEvidence } from "./evidence.js";
import { chainPoolLookup, networkOf, setsFromDeployment } from "./pools.js";
import { captureTrade, toRawReceipt, toRawTx } from "./trade.js";
import { buildGeneral, type GeneralCapture, type GeneralReport } from "../general.js";
import { captureGeneral } from "./general.js";
import { nodeWords } from "./words.js";

const out = (s: string) => process.stdout.write(s + "\n");
const err = (s: string) => process.stderr.write(s + "\n");
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

function flags(args: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) opt[a.slice(2)] = args[++i] ?? "";
    else pos.push(a);
  }
  return { pos, opt };
}

/** Paths at which two JSON values differ, at most `max`. */
export function diffPaths(a: unknown, b: unknown, path = "", acc: string[] = [], max = 20): string[] {
  if (acc.length >= max) return acc;
  if (canonicalJson(a) === canonicalJson(b)) return acc;
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[k], b[k], path ? `${path}.${k}` : k, acc, max);
  } else acc.push(`${path || "(root)"}: ${JSON.stringify(a)?.slice(0, 80)} != ${JSON.stringify(b)?.slice(0, 80)}`);
  return acc;
}

/** Rebuild a report or receipt from its capture. `generatedAt` is the capture's own time, so the result is deterministic. */
export function rebuild(capture: Record<string, unknown>, logIndex?: number) {
  if (capture.schema === "caliper-capture/1") return buildReport(capture as unknown as CoinCapture);
  if (capture.schema === "caliper-trade-capture/1") return buildTradeReceipt(capture as unknown as TradeCapture, logIndex);
  throw new Error(`not a capture file (schema ${String(capture.schema)})`);
}

async function recheck(capture: Record<string, unknown>, client: PublicClient): Promise<number> {
  let bad = 0;
  const say = (ok: boolean, what: string) => {
    if (!ok) bad++;
    out(`${ok ? "same     " : "DIFFERENT"}  ${what}`);
  };
  const chainId = await client.getChainId();
  const want = (capture.network as { chainId: number }).chainId;
  if (chainId !== want) {
    err(`This node is chain ${chainId}; the capture is from chain ${want}.`);
    return 2;
  }
  const again = async (receipt: { transactionHash: string; blockNumber: number; blockHash: string }, tx: unknown, label: string) => {
    const hash = receipt.transactionHash as `0x${string}`;
    const [r, t, b] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash }), client.getBlock({ blockNumber: BigInt(receipt.blockNumber) })]);
    say(canonicalJson(toRawReceipt(r)) === canonicalJson(receipt), `${label}: receipt and every log of ${hash}`);
    say(canonicalJson(toRawTx(t)) === canonicalJson(tx), `${label}: transaction sender, target, input and value`);
    say(b.hash.toLowerCase() === receipt.blockHash.toLowerCase(), `${label}: block ${receipt.blockNumber} is still ${receipt.blockHash}`);
  };
  if (capture.schema === "caliper-trade-capture/1") {
    const c = capture as unknown as TradeCapture;
    await again(c.receipt, c.tx, "trade");
    out("not rechecked  history at the block before (seat, referrers' share): ask an archive node with `recheck-trade`");
  } else if (capture.schema === "caliper-capture/1") {
    const c = capture as unknown as CoinCapture;
    if (c.launch) await again(c.launch.receipt, c.launch.tx, "launch");
    else out("not rechecked  launch: the capture holds no launch transaction");
    for (const code of c.code) {
      const now = (await client.getCode({ address: code.address as `0x${string}` })) ?? "0x";
      say(keccak256(now) === keccak256(code.code as `0x${string}`), `code of ${code.address} (today's code against the captured code)`);
    }
    out(`not rechecked  current balances and settings: they were read at block ${c.state.head.blockNumber}; a newer block may differ, rebuild a fresh report to compare`);
    out("not rechecked  the Bitcoin side (custody units, Rune id, in-flight crossings): these came from BNBench's own index; check the custody address on a Bitcoin explorer");
  } else {
    err("not a capture file");
    return 2;
  }
  out(bad ? `${bad} difference(s): the capture does not match this node.` : "Everything rechecked matches this node.");
  return bad ? 1 : 0;
}

const MARK: Record<string, string> = { yes: "yes    ", no: "no     ", partly: "partly ", unknown: "unknown", not_applicable: "-      " };

/** A general check as lines of text: the question, the answer, and what was read. */
export function printGeneral(r: GeneralReport): void {
  out(`${r.basics.name ?? "(no name)"} (${r.basics.symbol ?? "?"})  ${r.token}`);
  out(`${r.network.name}, block ${r.asOf.blockNumber}. Observations only: nothing here is a verdict, and there is no score.`);
  let section = "";
  for (const o of r.observations) {
    if (o.section !== section) out(`\n${(section = o.section).toUpperCase()}`);
    out(`  ${MARK[o.answer]}  ${o.question}${o.method === "simulated" ? "  [simulated]" : ""}`);
    out(`           ${o.detail}`);
  }
  out("\nNOT CHECKED");
  for (const n of r.notChecked) out(`  - ${n}`);
  out(`\ndigest ${r.digest}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { pos, opt } = flags(rest);
  const log = opt.log !== undefined ? Number(opt.log) : undefined;
  switch (cmd) {
    case "report":
    case "trade": {
      if (!pos[0]) break;
      const built = rebuild(readJson(pos[0]), log);
      if (opt.out) writeFileSync(opt.out, canonicalPretty(built));
      else process.stdout.write(canonicalPretty(built));
      return 0;
    }
    case "compare": {
      if (!pos[0] || !pos[1]) break;
      const given = readJson(pos[0]);
      // a file saved from the API may be the envelope { report | receipt, served }
      const body = (given.report ?? given.receipt ?? given) as Record<string, unknown>;
      const built = rebuild(readJson(pos[1]), typeof body.logIndex === "number" ? body.logIndex : log) as unknown as Record<string, unknown>;
      const strip = ({ generatedAt: _g, ...x }: Record<string, unknown>) => x;
      const same = canonicalJson(strip(built)) === canonicalJson(strip(body));
      if (same) {
        out(`The report follows from the inputs: digest ${String(built.digest)}.`);
        out("This shows the report was computed from these inputs. It does not show the inputs are true: run `recheck` against your own node for that.");
        return 0;
      }
      out("The report does NOT follow from the inputs. First differences:");
      for (const d of diffPaths(strip(body), strip(built))) out("  " + d);
      return 1;
    }
    case "vectors": {
      if (!pos[0]) break;
      const { cases } = readJson(pos[0]) as unknown as { cases: FeeVector[] };
      const bad = cases.filter((c) => canonicalJson(runVector(c)) !== canonicalJson(c.expect));
      out(`${cases.length} vectors, ${bad.length} differ${bad.length ? ": " + bad.slice(0, 10).map((b) => b.id).join(", ") : ""}`);
      return bad.length ? 1 : 0;
    }
    case "bundle": {
      if (!pos[0]) break;
      const ev = loadEvidence(pos[0]);
      if (!ev) {
        out("No manifest in that folder.");
        return 1;
      }
      out(`manifest ${ev.manifestSha256}\ntoolchain ${ev.toolchain}\n${ev.valid ? "digests match" : "DIGESTS DO NOT MATCH: " + ev.invalidReason}\n${ev.claims.length} claims`);
      for (const c of ev.claims) out(`  ${c.id}: ${c.theorems.join(", ")}`);
      return ev.valid ? 0 : 1;
    }
    case "recheck": {
      if (!pos[0] || !opt.rpc) break;
      return recheck(readJson(pos[0]), createPublicClient({ transport: http(opt.rpc) }));
    }
    case "check": {
      if (!pos[0] || !opt.rpc) break;
      if (!/^0x[0-9a-fA-F]{40}$/.test(pos[0])) {
        err("That is not an address: 0x followed by 40 hex digits.");
        return 2;
      }
      const client = createPublicClient({ transport: http(opt.rpc) });
      const cap = await captureGeneral(client, { network: networkOf(await client.getChainId()), token: pos[0] });
      if (opt.capture) writeFileSync(opt.capture, canonicalPretty(cap));
      if (cap.code === null) {
        out(`There is no contract at ${cap.token} on ${cap.network.name}.`);
        return 1;
      }
      const r = buildGeneral(cap);
      if (opt.out) writeFileSync(opt.out, canonicalPretty(r));
      printGeneral(r);
      return 0;
    }
    case "general": {
      if (!pos[0]) break;
      const cap = readJson(pos[0]);
      if (cap.schema !== "caliper-general-capture/1") {
        err(`not a general capture (schema ${String(cap.schema)})`);
        return 2;
      }
      const r = buildGeneral(cap as unknown as GeneralCapture);
      if (opt.out) writeFileSync(opt.out, canonicalPretty(r));
      else printGeneral(r);
      return 0;
    }
    case "recheck-trade": {
      if (!pos[0] || !opt.rpc || !opt.deployments) break;
      const dep = readJson(opt.deployments) as unknown as Parameters<typeof setsFromDeployment>[0] & { chainId: number };
      const client = createPublicClient({ transport: http(opt.rpc) });
      const sets = setsFromDeployment(dep);
      const cap = await captureTrade(client, { network: networkOf(dep.chainId), txHash: pos[0], sets, pool: chainPoolLookup(client, sets) });
      if (opt.capture) writeFileSync(opt.capture, canonicalPretty(cap));
      const trades = listTrades(cap);
      if (trades.length > 1 && log === undefined) {
        out("Several BNBench trades in this transaction; pick one with --log:");
        for (const t of trades) out(`  --log ${t.logIndex}  ${t.isBuy ? "buy " : "sell"} ${t.token}`);
        return 1;
      }
      const r = buildTradeReceipt(cap, log);
      if (opt.out) writeFileSync(opt.out, canonicalPretty(r));
      out(`${r.isBuy ? "Buy" : "Sell"} of ${r.symbol} in block ${r.block.blockNumber}, fee base ${r.feeBase?.raw ?? "unknown"} ${r.quote.symbol ?? ""}, total rate ${r.rates.totalBps ?? "unknown"} bps`);
      for (const row of r.rows) out(`  ${row.destination.padEnd(9)} expected ${String(row.expected?.raw ?? "unknown").padStart(24)}  observed ${String(row.observed?.raw ?? "unknown").padStart(24)}  ${row.result}`);
      for (const u of r.unknowns) out(`  unknown: ${u.field}: ${u.reason}`);
      out(r.firstDifference ?? (r.summary.mismatch ? "A check failed." : r.summary.unknown ? "Nothing differs; some fields could not be read." : "Every destination agrees to the unit."));
      return r.summary.mismatch ? 1 : 0;
    }
  }
  err(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]!.replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, ""));
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("caliper")) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      // the first line only: the full text of a node error repeats the node's address, which can hold a key
      err(nodeWords(e, 400));
      process.exit(2);
    },
  );
}
