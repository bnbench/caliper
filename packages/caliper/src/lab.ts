/**
 * "Try a mismatch": local examples only. Nothing here reads a chain, a
 * report or a cache; the site runs it in the browser on numbers the visitor edits.
 */
import { allocateV2, feeOn, sniperBps, totalBps, type Allocation } from "./rules.js";
import { covered, runeToToken } from "./units.js";

/** The required example: a fee base of 1,000,000 raw quote units on a second-set pool. Test inputs, not defaults. */
export const EXAMPLE = {
  feeBase: 1_000_000n,
  creatorFeeBps: 100n,
  buybackShareBps: 4_000n,
  referralShareBps: 3_000n,
  hasReferrer: true,
} as const;

export function exampleAllocation(): Allocation {
  const total = totalBps({ creatorFeeBps: EXAMPLE.creatorFeeBps, waiverBps: 0n, sniperBps: 0n });
  const fee = feeOn("exactInBuy", EXAMPLE.feeBase, total);
  return allocateV2({
    fee,
    totalBps: total,
    sniperBps: 0n,
    buybackShareBps: EXAMPLE.buybackShareBps,
    referralShareBps: EXAMPLE.referralShareBps,
    hasReferrer: EXAMPLE.hasReferrer,
  });
}

export type LabDestination = "creator" | "buyback" | "protocol" | "referrer";

export interface LabObserved {
  creator: bigint;
  buyback: bigint;
  protocol: bigint;
  referrer: bigint;
}

export interface LabRow {
  destination: LabDestination | "total";
  expected: bigint;
  observed: bigint;
  /** observed - expected. */
  difference: bigint;
  ok: boolean;
}

const NAMES: Record<LabDestination, string> = {
  creator: "The creator",
  buyback: "The buyback budget",
  protocol: "BNBench",
  referrer: "The referrer",
};

/**
 * Compare an allocation with what was "observed", destination by destination. The total can agree while
 * two destinations are each one unit off: that is two failed checks, not a pass.
 */
export function judgeAllocation(expected: Allocation, observed: LabObserved): { rows: LabRow[]; sentences: string[]; totalAgrees: boolean; failed: number } {
  const pairs: [LabDestination, bigint, bigint][] = [
    ["creator", expected.creator, observed.creator],
    ["buyback", expected.buyback, observed.buyback],
    ["protocol", expected.protocolNet, observed.protocol],
    ["referrer", expected.referral, observed.referrer],
  ];
  const rows: LabRow[] = pairs.map(([destination, e, o]) => ({ destination, expected: e, observed: o, difference: o - e, ok: o === e }));
  const sumObserved = observed.creator + observed.buyback + observed.protocol + observed.referrer;
  rows.push({ destination: "total", expected: expected.fee, observed: sumObserved, difference: sumObserved - expected.fee, ok: sumObserved === expected.fee });
  const sentences = pairs
    .filter(([, e, o]) => e !== o)
    .map(([d, e, o]) => {
      const n = o > e ? o - e : e - o;
      const unit = n === 1n ? "unit" : "units";
      return o < e ? `${NAMES[d]} received ${n} ${unit} too little.` : `${NAMES[d]} received ${n} extra ${unit}.`;
    });
  return { rows, sentences, totalAgrees: sumObserved === expected.fee, failed: rows.filter((r) => !r.ok && r.destination !== "total").length };
}

/** Move `units` from one destination to another, as the lab's buttons do. */
export function shiftUnits(o: LabObserved, from: LabDestination, to: LabDestination, units: bigint): LabObserved {
  const out = { ...o };
  out[from] -= units;
  out[to] += units;
  return out;
}

/** A surcharge someone charged `charged` bps at `elapsed` seconds: the rule's own answer, and whether it agrees. */
export function judgeSurcharge(p: { sniperFeeBps: bigint; sniperDuration: bigint; elapsed: bigint; chargedBps: bigint }) {
  const expected = sniperBps({ sniperFeeBps: p.sniperFeeBps, sniperDuration: p.sniperDuration, elapsed: p.elapsed, isBuy: true, exempt: false });
  return { expected, observed: p.chargedBps, ok: expected === p.chargedBps, expired: p.elapsed >= p.sniperDuration };
}

/** Backing with `removed` raw token units taken out of the bridge. */
export function judgeBacking(p: { outsideRuneUnits: bigint; scale: bigint; removed: bigint }) {
  const required = runeToToken(p.outsideRuneUnits, p.scale);
  const balance = required - p.removed;
  return { required, balance, shortfall: required > balance ? required - balance : 0n, ok: covered(balance, required) };
}
