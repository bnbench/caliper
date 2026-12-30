/**
 * Coin and Rune units, and the bridge's backing arithmetic.
 *
 * A coin has 18 decimals and its Rune 6, so one raw Rune unit is 10^12 raw token units. Every function
 * here is exact integer arithmetic and refuses an input it would have to round.
 *
 * Bridge accounting (contracts/src/RuneBridge.sol, `Stats`), all in token units:
 *   locked   = everything ever requested to Bitcoin
 *   pending  = requested, neither sent nor refunded yet (still refundable; the Runes are still in custody)
 *   sent     = marked sent to Bitcoin
 *   refunded = given back
 *   released = paid out for deposits from Bitcoin
 * so  locked = pending + sent + refunded,  outstanding = sent - released,
 * and the bridge must hold at least  outstanding + pending.
 */

export class UnitError extends Error {}

export function unitScale(tokenDecimals: number, runeDivisibility: number): bigint {
  if (!Number.isInteger(tokenDecimals) || !Number.isInteger(runeDivisibility)) throw new UnitError("decimals must be integers");
  if (runeDivisibility < 0 || tokenDecimals < runeDivisibility || tokenDecimals > 36) throw new UnitError("unsupported decimals");
  return 10n ** BigInt(tokenDecimals - runeDivisibility);
}

export function runeToToken(runeUnits: bigint, scale: bigint): bigint {
  if (runeUnits < 0n || scale <= 0n) throw new UnitError("negative amount or bad scale");
  return runeUnits * scale;
}

/** Exact only: a token amount that is not a whole number of Rune units is an error, never rounded. */
export function tokenToRune(tokenUnits: bigint, scale: bigint): bigint {
  if (tokenUnits < 0n || scale <= 0n) throw new UnitError("negative amount or bad scale");
  if (tokenUnits % scale !== 0n) throw new UnitError("not a whole number of Rune units");
  return tokenUnits / scale;
}

export interface BridgeStats {
  locked: bigint;
  sent: bigint;
  refunded: bigint;
  released: bigint;
  pending: bigint;
}

export interface BackingInput {
  scale: bigint;
  /** Rune units that exist: the confirmed premine, less anything observed burned. */
  issuedRuneUnits: bigint;
  /** Rune units on custody's unspent outputs. */
  custodyRuneUnits: bigint;
  stats: BridgeStats;
  /** The coin's balance of the bridge contract. */
  bridgeTokenBalance: bigint;
  /**
   * Rune units that have left custody in a Bitcoin transaction for a bridge request the bridge has not
   * marked sent yet (they are outside custody but still counted as pending on BSC).
   */
  leftCustodyNotMarked: bigint;
  /** Rune units that reached custody as deposits and have not been released on BSC yet. */
  inCustodyNotReleased: bigint;
}

export interface Backing {
  outsideRuneUnits: bigint;
  /** outside * scale: what the bridge should be holding for Runes at large. */
  requiredBacking: bigint;
  /** sent - released. */
  outstanding: bigint;
  /** outstanding + pending: everything the bridge owes or may have to refund. */
  liabilities: bigint;
  /** balance - liabilities. Negative: a shortfall. Positive: tokens nobody is owed (an unsolicited transfer). */
  excess: bigint;
  /** locked - (pending + sent + refunded). Not zero: the bridge's own counters disagree. */
  statsDrift: bigint;
  /**
   * requiredBacking - outstanding after the in-flight adjustments, in token units. Zero when Bitcoin and BSC
   * tell the same story; positive: more Runes at large than the bridge accounts for.
   */
  unexplained: bigint;
  /** The same difference before the in-flight adjustments. */
  rawDifference: bigint;
}

/**
 * The reconciliation. Bitcoin and BSC are never one atomic snapshot: the two in-flight terms name the only
 * ways they may differ at rest, and each must be matched to specific requests by the caller.
 */
export function reconcile(i: BackingInput): Backing {
  if (i.scale <= 0n) throw new UnitError("bad scale");
  for (const v of [i.issuedRuneUnits, i.custodyRuneUnits, i.bridgeTokenBalance, i.leftCustodyNotMarked, i.inCustodyNotReleased, ...Object.values(i.stats)]) {
    if (v < 0n) throw new UnitError("negative amount");
  }
  if (i.stats.released > i.stats.sent) throw new UnitError("released above sent");
  const outsideRuneUnits = i.issuedRuneUnits - i.custodyRuneUnits;
  const requiredBacking = outsideRuneUnits * i.scale;
  const outstanding = i.stats.sent - i.stats.released;
  const liabilities = outstanding + i.stats.pending;
  const rawDifference = requiredBacking - outstanding;
  // Runes that left custody for a request still "pending" on BSC raise the Bitcoin side early;
  // deposits sitting in custody before their release lower it early.
  const unexplained = rawDifference - i.leftCustodyNotMarked * i.scale + i.inCustodyNotReleased * i.scale;
  return {
    outsideRuneUnits,
    requiredBacking,
    outstanding,
    liabilities,
    excess: i.bridgeTokenBalance - liabilities,
    statsDrift: i.stats.locked - (i.stats.pending + i.stats.sent + i.stats.refunded),
    unexplained,
    rawDifference,
  };
}

/** The balance covers what is required. One unit under a positive requirement is not covered. */
export const covered = (balance: bigint, required: bigint) => balance >= required;
