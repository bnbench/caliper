/**
 * The TypeScript rules against the vectors the Lean model wrote (proofs/vectors). Agreement here is a test
 * of this file against the model on those inputs; the theorems are about the model, not about this file.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RuleError, allocateV2, feeOn, mulDivCeil, runVector, sitterWaiverBps, sniperBps, totalBps, type FeeVector } from "./rules.js";
import { covered, reconcile, runeToToken, tokenToRune, unitScale, UnitError } from "./units.js";

const dir = new URL("../../../proofs/vectors/", import.meta.url);
const have = existsSync(new URL("fees.json", dir));
const load = (name: string) => JSON.parse(readFileSync(new URL(name, dir), "utf8"));

describe.skipIf(!have)("Lean vectors", () => {
  it("every fee vector: rates, fee and each recipient, to the unit", () => {
    const { cases } = load("fees.json") as { cases: FeeVector[] };
    expect(cases.length).toBeGreaterThan(1000);
    const bad = cases.filter((c) => JSON.stringify(runVector(c)) !== JSON.stringify(c.expect)).map((c) => c.id);
    expect(bad).toEqual([]);
    // the vectors cover both sets and all four paths
    expect(new Set(cases.map((c) => `${c.set}:${c.path}`)).size).toBe(8);
  });

  it("every seat-time vector", () => {
    const { cases } = load("sitter.json") as { cases: { id: string; path: string; eligible: boolean; creatorFeeBps: number; sitterDiscountBps: number; seat: number; expect: { waiverBps: number } }[] };
    const bad = cases.filter((c) => {
      const w = c.path === "exactInSell" ? sitterWaiverBps({ creatorFeeBps: BigInt(c.creatorFeeBps), sitterDiscountBps: BigInt(c.sitterDiscountBps), seatSeconds: BigInt(c.seat), eligible: c.eligible }) : 0n;
      return Number(w) !== c.expect.waiverBps;
    });
    expect(bad.map((c) => c.id)).toEqual([]);
  });

  it("every unit vector: conversion, valid bridge amounts and coverage", () => {
    const u = load("units.json") as {
      conversions: { id: string; tokenDecimals: number; runeDivisibility: number; runeUnits: string; expect: { scale: string; tokenUnits: string } }[];
      amounts: { id: string; tokenDecimals: number; runeDivisibility: number; tokenUnits: string; expect: { valid: boolean; runeUnits: string; roundTrip: boolean } }[];
      coverage: { id: string; tokenDecimals: number; runeDivisibility: number; issuedRuneUnits: string; custodyRuneUnits: string; bridgeTokenBalance: string; expect: { outsideRuneUnits: string; requiredBacking: string; covered: boolean; shortfall: string; excess: string } }[];
    };
    for (const c of u.conversions) {
      const s = unitScale(c.tokenDecimals, c.runeDivisibility);
      expect([c.id, s.toString(), runeToToken(BigInt(c.runeUnits), s).toString()]).toEqual([c.id, c.expect.scale, c.expect.tokenUnits]);
      expect(tokenToRune(runeToToken(BigInt(c.runeUnits), s), s)).toBe(BigInt(c.runeUnits));
    }
    for (const c of u.amounts) {
      const s = unitScale(c.tokenDecimals, c.runeDivisibility);
      const t = BigInt(c.tokenUnits);
      const whole = t % s === 0n;
      expect([c.id, whole, t > 0n && whole]).toEqual([c.id, c.expect.roundTrip, c.expect.valid]);
      if (whole) expect(tokenToRune(t, s).toString()).toBe(c.expect.runeUnits);
      else expect(() => tokenToRune(t, s)).toThrowError(UnitError); // never rounded
    }
    for (const c of u.coverage) {
      const s = unitScale(c.tokenDecimals, c.runeDivisibility);
      const outside = BigInt(c.issuedRuneUnits) - BigInt(c.custodyRuneUnits);
      const required = runeToToken(outside, s);
      const bal = BigInt(c.bridgeTokenBalance);
      expect([c.id, outside.toString(), required.toString(), covered(bal, required), (required > bal ? required - bal : 0n).toString(), (bal > required ? bal - required : 0n).toString()]).toEqual([
        c.id,
        c.expect.outsideRuneUnits,
        c.expect.requiredBacking,
        c.expect.covered,
        c.expect.shortfall,
        c.expect.excess,
      ]);
    }
  });
});

describe("rules: edges the acceptance table names", () => {
  const split = (base: bigint, creator: bigint, dial: bigint, ref = 0n, hasReferrer = false) => {
    const total = totalBps({ creatorFeeBps: creator, waiverBps: 0n, sniperBps: 0n });
    return allocateV2({ fee: feeOn("exactInBuy", base, total), totalBps: total, sniperBps: 0n, buybackShareBps: dial, referralShareBps: ref, hasReferrer });
  };

  it("fee dial 0%, 40% and 100% leave the trader's total and the protocol's part alone", () => {
    const a = [0n, 4_000n, 10_000n].map((d) => split(1_000_000n, 100n, d));
    expect(a.map((x) => x.fee)).toEqual([12_500n, 12_500n, 12_500n]);
    expect(a.map((x) => x.protocol)).toEqual([2_500n, 2_500n, 2_500n]);
    expect(a.map((x) => [x.creator, x.buyback])).toEqual([
      [10_000n, 0n],
      [6_000n, 4_000n],
      [0n, 10_000n],
    ]);
  });

  it("zero creator fee: the whole fee is the protocol's", () => {
    const a = split(1_000_000n, 0n, 4_000n);
    expect([a.fee, a.protocol, a.creator, a.buyback]).toEqual([2_500n, 2_500n, 0n, 0n]);
  });

  it("small amounts: the fee rounds up, and dust goes to the creator's side, not the protocol's", () => {
    expect(split(1n, 100n, 0n)).toMatchObject({ fee: 1n, protocol: 0n, creator: 1n });
    expect(split(79n, 100n, 4_000n)).toMatchObject({ fee: 1n, protocol: 0n, creator: 1n, buyback: 0n });
    expect(split(400n, 100n, 4_000n)).toMatchObject({ fee: 5n, protocol: 1n, creator: 3n, buyback: 1n });
    expect(split(0n, 100n, 4_000n).fee).toBe(0n);
  });

  it("surcharge: start, one second before expiry, expiry, after, the launchpad's buy, a sell", () => {
    const s = (elapsed: bigint, isBuy = true, exempt = false) => sniperBps({ sniperFeeBps: 2_500n, sniperDuration: 300n, elapsed, isBuy, exempt });
    expect([s(0n), s(299n), s(300n), s(301n), s(0n, true, true), s(0n, false)]).toEqual([2_500n, 8n, 0n, 0n, 0n, 0n]);
  });

  it("referrer absent or present: the creator's side never changes", () => {
    const none = split(1_000_000n, 100n, 4_000n, 3_000n, false);
    const some = split(1_000_000n, 100n, 4_000n, 3_000n, true);
    expect([none.referral, none.protocolNet]).toEqual([0n, 2_500n]);
    expect([some.referral, some.protocolNet]).toEqual([750n, 1_750n]);
    expect([some.creator, some.buyback, some.fee]).toEqual([none.creator, none.buyback, none.fee]);
  });

  it("refuses terms outside the deployed caps instead of computing on them", () => {
    expect(() => totalBps({ creatorFeeBps: 201n, waiverBps: 0n, sniperBps: 0n })).toThrowError(RuleError);
    expect(() => sniperBps({ sniperFeeBps: 5_001n, sniperDuration: 300n, elapsed: 0n, isBuy: true, exempt: false })).toThrowError(RuleError);
    expect(() => allocateV2({ fee: 1n, totalBps: 125n, sniperBps: 0n, buybackShareBps: 10_001n, referralShareBps: 0n, hasReferrer: false })).toThrowError(RuleError);
    expect(() => mulDivCeil(1n, 1n, 0n)).toThrowError(RuleError);
  });
});

describe("backing arithmetic", () => {
  const base = { scale: 10n ** 12n, issuedRuneUnits: 10n ** 15n, leftCustodyNotMarked: 0n, inCustodyNotReleased: 0n };
  const stats = (sent: bigint, released = 0n, pending = 0n, refunded = 0n) => ({ locked: sent + pending + refunded, sent, refunded, released, pending });

  it("nothing crossed", () => {
    const r = reconcile({ ...base, custodyRuneUnits: 10n ** 15n, stats: stats(0n), bridgeTokenBalance: 0n });
    expect([r.outsideRuneUnits, r.requiredBacking, r.liabilities, r.excess, r.unexplained, r.statsDrift]).toEqual([0n, 0n, 0n, 0n, 0n, 0n]);
  });

  it("one raw Rune unit outside is 10^12 raw token units", () => {
    const r = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 1n, stats: stats(10n ** 12n), bridgeTokenBalance: 10n ** 12n });
    expect([r.requiredBacking, r.unexplained, r.excess]).toEqual([10n ** 12n, 0n, 0n]);
    const short = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 1n, stats: stats(10n ** 12n), bridgeTokenBalance: 10n ** 12n - 1n });
    expect(short.excess).toBe(-1n);
    expect(covered(10n ** 12n - 1n, short.liabilities)).toBe(false);
  });

  it("an unsolicited transfer is excess, and creates no Runes", () => {
    const r = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 5n, stats: stats(5n * 10n ** 12n), bridgeTokenBalance: 5n * 10n ** 12n + 777n });
    expect([r.excess, r.unexplained]).toEqual([777n, 0n]);
  });

  it("pending escrow is owed too, and is not counted twice", () => {
    const r = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 5n, stats: stats(5n * 10n ** 12n, 0n, 3n * 10n ** 12n), bridgeTokenBalance: 8n * 10n ** 12n });
    expect([r.outstanding, r.liabilities, r.excess]).toEqual([5n * 10n ** 12n, 8n * 10n ** 12n, 0n]);
  });

  it("in-flight differences are explained only by the named amounts", () => {
    // 2 units left custody for a request not marked sent yet
    const out = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 7n, stats: stats(5n * 10n ** 12n, 0n, 2n * 10n ** 12n), bridgeTokenBalance: 7n * 10n ** 12n, leftCustodyNotMarked: 2n });
    expect([out.rawDifference, out.unexplained]).toEqual([2n * 10n ** 12n, 0n]);
    // 3 units came back to custody and are not released yet
    const back = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 2n, stats: stats(5n * 10n ** 12n), bridgeTokenBalance: 5n * 10n ** 12n, inCustodyNotReleased: 3n });
    expect([back.rawDifference, back.unexplained]).toEqual([-3n * 10n ** 12n, 0n]);
    // one unit more at large than anything explains
    const gap = reconcile({ ...base, custodyRuneUnits: 10n ** 15n - 8n, stats: stats(5n * 10n ** 12n, 0n, 2n * 10n ** 12n), bridgeTokenBalance: 7n * 10n ** 12n, leftCustodyNotMarked: 2n });
    expect(gap.unexplained).toBe(10n ** 12n);
  });

  it("refuses impossible inputs", () => {
    expect(() => reconcile({ ...base, custodyRuneUnits: 0n, stats: stats(1n, 2n), bridgeTokenBalance: 0n })).toThrowError(UnitError);
    expect(() => unitScale(5, 6)).toThrowError(UnitError);
  });
});
