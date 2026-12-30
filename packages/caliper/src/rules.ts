/**
 * The fee rules of both BNBench contract sets, written again from the Solidity as plain integer functions
 *. This file imports nothing from the indexer, the API or the site's quote
 * code: it is the "expected" column, and must not share a calculation with the "observed" one.
 *
 * Source of every line:
 *   set 1: contracts/src/BNBenchHook.sol      `_feeBps`, `beforeSwap`, `_afterFee`, `_protocolPart`, `_collect`
 *   set 2: contracts/src/v2/BNBenchHookV2.sol `_rates`, `_sitterWaiver`, `beforeSwap`, `_afterFee`, `_collect`
 *
 * The same functions exist in Lean (proofs/Caliper) and are compared with this file and with the
 * contracts on shared vectors (proofs/vectors/fees.json). That comparison is a test, not a proof.
 */
import type { SwapPath } from "./types.js";

export const BPS = 10_000n;
export const PROTOCOL_FEE_BPS = 25n;
export const MAX_CREATOR_FEE_BPS = 200n;
export const MAX_SNIPER_FEE_BPS = 5_000n;
export const MAX_SNIPER_DURATION = 3_600n;
export const MAX_REFERRAL_SHARE_BPS = 5_000n;
export const SNIPER_PROTOCOL_DIVISOR = 4n;
export const SITTER_FULL_AFTER = 30n * 24n * 3_600n;
/** Fee bases come from int128 pool deltas. */
export const MAX_AMOUNT = 2n ** 127n - 1n;

export const RULESETS = {
  1: "bnbench-set1@1",
  2: "bnbench-set2@1",
} as const;
export type RulesetId = (typeof RULESETS)[keyof typeof RULESETS];

export class RuleError extends Error {}

const need = (ok: boolean, what: string) => {
  if (!ok) throw new RuleError(what);
};

/** OpenZeppelin `Math.mulDiv(a, b, d, Rounding.Ceil)`. */
export function mulDivCeil(a: bigint, b: bigint, d: bigint): bigint {
  need(d > 0n, "division by zero");
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
}

/**
 * Anti-sniper surcharge in bps: `sniperFeeBps * (duration - elapsed) / duration` on a buy inside the window,
 * zero for sells, after expiry, when the pool has none, and for the launchpad's own buy at launch.
 */
export function sniperBps(p: { sniperFeeBps: bigint; sniperDuration: bigint; elapsed: bigint; isBuy: boolean; exempt: boolean }): bigint {
  need(p.sniperFeeBps >= 0n && p.sniperFeeBps <= MAX_SNIPER_FEE_BPS, "sniperFeeBps out of range");
  need(p.sniperDuration >= 0n && p.sniperDuration <= MAX_SNIPER_DURATION, "sniperDuration out of range");
  need(p.elapsed >= 0n, "elapsed is negative");
  if (!p.isBuy || p.sniperFeeBps === 0n || p.exempt) return 0n;
  if (p.elapsed >= p.sniperDuration) return 0n;
  return (p.sniperFeeBps * (p.sniperDuration - p.elapsed)) / p.sniperDuration;
}

/**
 * Bps of the creator's rate waived for a seller (set 2, `_sitterWaiver`). `eligible` is everything the hook
 * checks before the arithmetic: a listed router named the seller, the pool has a discount, the seller's seat
 * started in the past, and the seller's wallet holds at least the coins sold.
 */
export function sitterWaiverBps(p: { creatorFeeBps: bigint; sitterDiscountBps: bigint; seatSeconds: bigint; eligible: boolean }): bigint {
  need(p.creatorFeeBps >= 0n && p.creatorFeeBps <= MAX_CREATOR_FEE_BPS, "creatorFeeBps out of range");
  need(p.sitterDiscountBps >= 0n && p.sitterDiscountBps <= BPS, "sitterDiscountBps out of range");
  need(p.seatSeconds >= 0n, "seat is negative");
  if (!p.eligible || p.sitterDiscountBps === 0n || p.creatorFeeBps === 0n) return 0n;
  const seat = p.seatSeconds > SITTER_FULL_AFTER ? SITTER_FULL_AFTER : p.seatSeconds;
  return (p.creatorFeeBps * p.sitterDiscountBps * seat) / (BPS * SITTER_FULL_AFTER);
}

export interface RateInput {
  creatorFeeBps: bigint;
  /** Already-computed waiver (0 on set 1 and on every path but an exact-input sell). */
  waiverBps: bigint;
  sniperBps: bigint;
}

/** Total fee rate of one swap in bps: creator (less the waiver) + protocol + surcharge. */
export function totalBps(r: RateInput): bigint {
  need(r.creatorFeeBps >= 0n && r.creatorFeeBps <= MAX_CREATOR_FEE_BPS, "creatorFeeBps out of range");
  need(r.waiverBps >= 0n && r.waiverBps <= r.creatorFeeBps, "waiver above the creator rate");
  need(r.sniperBps >= 0n && r.sniperBps <= MAX_SNIPER_FEE_BPS, "sniper rate out of range");
  return r.creatorFeeBps - r.waiverBps + PROTOCOL_FEE_BPS + r.sniperBps;
}

/**
 * The fee on a fee base, by path.
 * - exactInBuy: the buyer names what they pay; the fee is a share of it. Base = amount paid.
 * - exactOutSell: the seller names what they receive; the fee is added on top. Base = amount received.
 * - exactOutBuy: the buyer names the coins; the fee is added on top of what the pool takes. Base = pool amount.
 * - exactInSell: the seller names the coins; the fee is a share of what the pool pays. Base = pool amount.
 */
export function feeOn(path: SwapPath, base: bigint, total: bigint): bigint {
  need(base >= 0n && base <= MAX_AMOUNT, "fee base out of range");
  need(total >= 0n && total < BPS, "total rate out of range");
  return path === "exactInBuy" || path === "exactInSell" ? mulDivCeil(base, total, BPS) : mulDivCeil(base, total, BPS - total);
}

/** The protocol's part of a fee before any referral: its 25 bps plus a quarter of the surcharge. */
export function protocolPart(fee: bigint, total: bigint, sniper: bigint): bigint {
  need(total > 0n, "total rate is zero");
  return (fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper)) / (total * SNIPER_PROTOCOL_DIVISOR);
}

export interface Allocation {
  fee: bigint;
  /** Protocol's part before the referral. */
  protocol: bigint;
  /** Credited to the creator in the fee vault. */
  creator: bigint;
  /** Kept by the hook to buy the coin back after the trade. */
  buyback: bigint;
  /** Credited to the protocol: `protocol - referral`. */
  protocolNet: bigint;
  /** Credited to the referrer, out of the protocol's part. */
  referral: bigint;
}

/** Set 2 `_collect`: how one fee is divided. */
export function allocateV2(p: {
  fee: bigint;
  totalBps: bigint;
  sniperBps: bigint;
  buybackShareBps: bigint;
  referralShareBps: bigint;
  hasReferrer: boolean;
}): Allocation {
  need(p.fee >= 0n, "fee is negative");
  need(p.buybackShareBps >= 0n && p.buybackShareBps <= BPS, "buybackShareBps out of range");
  need(p.referralShareBps >= 0n && p.referralShareBps <= MAX_REFERRAL_SHARE_BPS, "referralShareBps out of range");
  if (p.fee === 0n) return { fee: 0n, protocol: 0n, creator: 0n, buyback: 0n, protocolNet: 0n, referral: 0n };
  const protocol = protocolPart(p.fee, p.totalBps, p.sniperBps);
  const creatorPart = p.fee - protocol;
  const buyback = (creatorPart * p.buybackShareBps) / BPS;
  const creator = creatorPart - buyback;
  const referral = p.hasReferrer ? (protocol * p.referralShareBps) / BPS : 0n;
  return { fee: p.fee, protocol, creator, buyback, protocolNet: protocol - referral, referral };
}

/** Set 1 `_collect`: a pool either pays its creator or spends the whole creator part on the buyback. */
export function allocateV1(p: { fee: bigint; totalBps: bigint; sniperBps: bigint; buyback: boolean }): Allocation {
  need(p.fee >= 0n, "fee is negative");
  if (p.fee === 0n) return { fee: 0n, protocol: 0n, creator: 0n, buyback: 0n, protocolNet: 0n, referral: 0n };
  const protocol = protocolPart(p.fee, p.totalBps, p.sniperBps);
  const rest = p.fee - protocol;
  return { fee: p.fee, protocol, creator: p.buyback ? 0n : rest, buyback: p.buyback ? rest : 0n, protocolNet: protocol, referral: 0n };
}

/** One case of proofs/vectors/fees.json. */
export interface FeeVector {
  id: string;
  set: 1 | 2;
  path: SwapPath;
  amount: string;
  creatorFeeBps: number;
  buybackShareBps: number;
  sniperFeeBps: number;
  sniperDuration: number;
  elapsed: number;
  exempt: boolean;
  waiverBps: number;
  hasReferrer: boolean;
  referralShareBps: number;
  expect: { totalBps: number; sniperBps: number; fee: string; protocol: string; creator: string; buyback: string; protocolNet: string; referral: string };
}

/** Run one vector through these rules. Used by the tests and by `caliper vectors`. */
export function runVector(v: FeeVector): FeeVector["expect"] {
  const isBuy = v.path === "exactInBuy" || v.path === "exactOutBuy";
  const sniper = sniperBps({
    sniperFeeBps: BigInt(v.sniperFeeBps),
    sniperDuration: BigInt(v.sniperDuration),
    elapsed: BigInt(v.elapsed),
    isBuy,
    exempt: v.exempt,
  });
  const total = totalBps({ creatorFeeBps: BigInt(v.creatorFeeBps), waiverBps: BigInt(v.waiverBps), sniperBps: sniper });
  const fee = feeOn(v.path, BigInt(v.amount), total);
  const a =
    v.set === 1
      ? allocateV1({ fee, totalBps: total, sniperBps: sniper, buyback: v.buybackShareBps === 10_000 })
      : allocateV2({
          fee,
          totalBps: total,
          sniperBps: sniper,
          buybackShareBps: BigInt(v.buybackShareBps),
          referralShareBps: BigInt(v.referralShareBps),
          hasReferrer: v.hasReferrer,
        });
  return {
    totalBps: Number(total),
    sniperBps: Number(sniper),
    fee: a.fee.toString(),
    protocol: a.protocol.toString(),
    creator: a.creator.toString(),
    buyback: a.buyback.toString(),
    protocolNet: a.protocolNet.toString(),
    referral: a.referral.toString(),
  };
}
