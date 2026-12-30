/**
 * Whole reports from recorded mainnet coins (fixtures/README.md), with the real proof manifest when the
 * proofs folder is present. Every "changed" case alters one thing in memory and says which.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical.js";
import type { CoinCapture, EvidenceBundle } from "./capture.js";
import { clone, loadCoin } from "./fixtures.testutil.js";
import { loadEvidence } from "./node/evidence.js";
import { buildReport } from "./report.js";
import type { Check, CaliperReport } from "./types.js";

const proofsDir = fileURLToPath(new URL("../../../proofs", import.meta.url));
const haveProofs = existsSync(`${proofsDir}/manifest.json`);
const evidence = haveProofs ? loadEvidence(proofsDir) : null;
const coin = (name: Parameters<typeof loadCoin>[0], ev: EvidenceBundle | null = evidence): CoinCapture => ({ ...loadCoin(name), evidence: ev });
const report = (c: CoinCapture) => buildReport(c) as CaliperReport;
const by = (r: CaliperReport, id: string): Check => {
  const k = r.checks.find((x) => x.id === id);
  if (!k) throw new Error(`no check ${id}`);
  return k;
};
const count = (r: CaliperReport, result: Check["result"]) => r.checks.filter((k) => k.result === result).length;

describe("recorded mainnet coins, whole report", () => {
  it.each(["coin-56-set1-bnbench", "coin-56-set2-bnbench", "coin-56-set2-fine"] as const)("%s: no mismatch, nothing unknown, every check carries a method and a source", (name) => {
    const r = report(coin(name));
    expect(r.network).toMatchObject({ chainId: 56, testnet: false });
    expect([count(r, "mismatch"), count(r, "unknown"), count(r, "pending")]).toEqual([0, 0, 0]);
    expect(r.summary.headline).toBeNull();
    expect(r.summary.pass).toBe(count(r, "pass"));
    for (const k of r.checks) {
      expect(["onchain", "code_match", "model_proved", "simulated", "reconciled"]).toContain(k.method);
      expect(k.sources.length, k.id).toBeGreaterThan(0);
      expect(k.claim.length, k.id).toBeGreaterThan(10);
    }
    // no overall score or verdict anywhere in the report
    expect(Object.keys(r)).not.toEqual(expect.arrayContaining(["score", "safe", "audited", "verdict", "rating"]));
  });

  it("the same capture gives the same bytes and the same digest; another coin gives another", () => {
    const a = report(coin("coin-56-set2-fine"));
    const b = report(clone(coin("coin-56-set2-fine")));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(a.digest).toBe(b.digest);
    expect(report(coin("coin-56-set2-bnbench")).digest).not.toBe(a.digest);
  });

  it("two coins called BNBENCH: each report is its own address, set, ruleset and contracts", () => {
    const one = report(coin("coin-56-set1-bnbench"));
    const two = report(coin("coin-56-set2-bnbench"));
    expect([one.coin.symbol, two.coin.symbol]).toEqual(["BNBENCH", "BNBENCH"]);
    expect(one.coin.token).not.toBe(two.coin.token);
    expect([one.coin.contractSet, two.coin.contractSet]).toEqual([1, 2]);
    expect([one.rulesetId, two.rulesetId]).toEqual(["bnbench-set1@1", "bnbench-set2@1"]);
    const hook = (r: CaliperReport) => r.contracts.find((c) => c.role === "hook")!.address;
    expect(hook(one)).not.toBe(hook(two));
    // a first-set coin is never read through second-set rules
    expect(by(one, "launch.sitter_discount").result).toBe("not_applicable");
    expect(one.checks.some((k) => k.id === "proof.fees.dial")).toBe(false);
    expect(by(two, "launch.sitter_discount").result).toBe("pass");
  });

  it.skipIf(!haveProofs)("proofs are applied only to the set whose contract a claim names, and each says what it assumes", () => {
    const one = report(coin("coin-56-set1-bnbench"));
    const two = report(coin("coin-56-set2-bnbench"));
    expect(evidence!.valid).toBe(true);
    expect(by(one, "proof.manifest").result).toBe("pass");
    expect(by(one, "proof.fees.conservation")).toMatchObject({ method: "model_proved", result: "pass" });
    for (const id of ["proof.fees.dial", "proof.fees.referral", "proof.sitter.waiver", "proof.fees.sitter-protocol-floor"]) {
      expect(one.checks.some((k) => k.id === id), id).toBe(false);
      expect(by(two, id).result, id).toBe("pass");
    }
    for (const k of two.checks.filter((x) => x.method === "model_proved" && x.id !== "proof.manifest")) expect(k.assumptions.length, k.id).toBeGreaterThan(0);
    expect(two.proofs.notProved.join(" ")).toMatch(/bytecode|Solidity/);
  });
});

describe("one thing changed", () => {
  it("no reference builds: code is unknown, and no proof is applied to this coin", () => {
    const c = coin("coin-56-set2-bnbench");
    const r = report({ ...c, references: { ...c.references!, builds: [] } });
    expect(by(r, "code.hook").result).toBe("unknown");
    expect(count(r, "mismatch")).toBe(0);
    const proofs = r.checks.filter((k) => k.id.startsWith("proof.") && k.id !== "proof.manifest");
    if (haveProofs) {
      expect(proofs.length).toBeGreaterThan(5);
      expect(proofs.every((k) => k.result === "unknown")).toBe(true);
    }
    // what the chain itself shows still stands
    expect(by(r, "launch.creator_fee").result).toBe("pass");
    expect(r.summary.headline?.result).toBe("unknown");
  });

  it("hook code that is not the reference build: mismatch first, and fee proofs are not applied", () => {
    const c = coin("coin-56-set2-bnbench");
    const code = c.code.map((x) => (x.address === c.set.hook && x.code ? { ...x, code: x.code.slice(0, 200) + (x.code[200] === "0" ? "1" : "0") + x.code.slice(201) } : x));
    const r = report({ ...c, code });
    expect(by(r, "code.hook").result).toBe("mismatch");
    expect(r.checks[0]!.result).toBe("mismatch");
    expect(r.summary.headline?.result).toBe("mismatch");
    if (haveProofs) {
      expect(by(r, "proof.fees.conservation").result).toBe("unknown");
      // bridge code still matches, so the unit proofs still apply
      expect(by(r, "proof.units.exact-conversion").result).toBe("pass");
    }
  });

  it.skipIf(!haveProofs)("a manifest that does not match its files: a mismatch, and nothing is model-proved", () => {
    const r = report(coin("coin-56-set2-bnbench", { ...evidence!, valid: false, invalidReason: "Caliper/Fees.lean differs from the manifest" }));
    expect(by(r, "proof.manifest")).toMatchObject({ result: "mismatch", reasonCode: "manifest_invalid" });
    expect(r.checks.filter((k) => k.method === "model_proved" && k.result === "pass")).toEqual([]);
  });

  it("no manifest at all: proofs are unknown, never passed", () => {
    const r = report(coin("coin-56-set2-bnbench", null));
    expect(by(r, "proof.manifest")).toMatchObject({ result: "unknown", reasonCode: "manifest_missing" });
    expect(r.checks.filter((k) => k.method === "model_proved" && k.result === "pass")).toEqual([]);
  });

  it("the dead address's claim is one unit below the coins bought back", () => {
    const c = coin("coin-56-set2-fine");
    const less = clone(c);
    less.state.pool.deadClaim = (BigInt(c.state.pool.deadClaim!) - 1n).toString();
    expect(by(report(less), "fees.buyback_locked")).toMatchObject({ result: "mismatch", reasonCode: "claim_below_bought" });
    // a claim somebody else sent to the dead address does not fail it
    const more = clone(c);
    more.state.pool.deadClaim = (BigInt(c.state.pool.deadClaim!) + 5n).toString();
    expect(by(report(more), "fees.buyback_locked").result).toBe("pass");
  });

  it("an index far behind the chain: its sums are unknown, with the lag named", () => {
    const c = clone(coin("coin-56-set2-fine"));
    c.index.bitcoin.bscCursor = { ...c.index.bitcoin.bscCursor!, block: c.state.head.blockNumber - 5_000 };
    const k = by(report(c), "fees.buyback_locked");
    expect(k).toMatchObject({ result: "unknown", reasonCode: "index_stale" });
    expect(k.freshness.stale).toBe(true);
    expect(k.reason).toMatch(/5000 blocks behind/);
  });

  it("a report built long after the chain data was read marks it stale", () => {
    const c = clone(coin("coin-56-set1-bnbench"));
    c.capturedAt = c.state.head.timestamp + 3_600;
    const r = report(c);
    expect(r.asOf.stale).toBe(true);
    expect(r.asOf.staleReason).toMatch(/60 minutes old/);
  });

  it("a test network is labelled as one", () => {
    const c = clone(coin("coin-56-set2-bnbench"));
    c.network = { ...c.network, chainId: 97, name: "BNB Smart Chain Testnet", testnet: true };
    const r = report(c);
    expect(r.network).toMatchObject({ chainId: 97, testnet: true });
    expect(r.digest).not.toBe(report(coin("coin-56-set2-bnbench")).digest);
  });
});
