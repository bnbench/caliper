/**
 * One trade's fee receipt, from its transaction receipt.
 *
 * Two columns that never share a calculation:
 *   expected : ./rules.ts applied to the pool's launch terms, the block time and the pool's own swap amount
 *   observed : what other contracts logged in the same transaction: the PoolManager's Swap event and its
 *              ERC-6909 claim mints and burns, and the fee vault's Accrued event
 * The hook's own Trade event is only cross-checked against those; it is never the source of an expected value.
 *
 * Order of logs for one trade (read from BNBenchHook / BNBenchHookV2 and Uniswap v4's PoolManager):
 *   fee on the named quote side ("before"):  claim mint -> Accrued [-> Referral] -> Swap -> Trade
 *   fee on the other side ("after"):         Swap -> claim mint -> Accrued [-> Referral] -> Trade
 *   then, when part of the fee buys the coin back: Swap by the hook -> claim burn -> claim mint to the dead
 *   address -> Buyback.
 * So the position of the claim mint relative to the Swap event tells an exact-input buy from an exact-output
 * one (and the reverse for sells) without the transaction's calldata.
 */
import { decodeEventLog, type Abi } from "viem";
import { bnbenchHookAbi, bnbenchHookV2Abi, feeVaultAbi, feeVaultV2Abi } from "./abis.js";
import { DEAD, ZERO, erc20Events, poolManagerEvents } from "./abi.js";
import { digestOf } from "./canonical.js";
import type { RawLog, SetAddresses, TradeCapture } from "./capture.js";
import { amount, mkCheck, sortChecks, summarize, vAmount, vHash, vInt } from "./check.js";
import { RULESETS, RuleError, allocateV1, allocateV2, feeOn, sitterWaiverBps, sniperBps, totalBps, type Allocation } from "./rules.js";
import type { Amount, Check, CheckResult, FeeDestination, Freshness, ReceiptRow, SourceRef, SwapPath, TradeReceipt } from "./types.js";

export class TradeError extends Error {
  constructor(
    public code: "no_trade" | "ambiguous" | "unknown_pool" | "bad_index",
    message: string,
  ) {
    super(message);
  }
}

interface Decoded {
  log: RawLog;
  name: string;
  args: Record<string, unknown>;
}

const lc = (s: unknown) => String(s).toLowerCase();
const big = (v: unknown) => BigInt(v as bigint);
const abs = (v: bigint) => (v < 0n ? -v : v);

function decode(abi: Abi, log: RawLog): Decoded | null {
  try {
    const d = decodeEventLog({ abi, data: log.data as `0x${string}`, topics: log.topics as [`0x${string}`, ...`0x${string}`[]], strict: true });
    return { log, name: String(d.eventName), args: (d.args ?? {}) as unknown as Record<string, unknown> };
  } catch {
    return null;
  }
}

interface Indexed {
  /** Hook events of both sets: Trade, Buyback, Referral. */
  hook: (Decoded & { set: SetAddresses })[];
  vault: (Decoded & { set: SetAddresses })[];
  pm: Decoded[];
  erc20: Decoded[];
}

function index(c: TradeCapture): Indexed {
  const out: Indexed = { hook: [], vault: [], pm: [], erc20: [] };
  const pms = new Set(c.sets.map((s) => s.poolManager));
  for (const log of c.receipt.logs) {
    const set = c.sets.find((s) => s.hook === log.address || s.feeVault === log.address);
    if (set && log.address === set.hook) {
      const d = decode((set.contractSet === 1 ? bnbenchHookAbi : bnbenchHookV2Abi) as Abi, log);
      if (d) out.hook.push({ ...d, set });
    } else if (set && log.address === set.feeVault) {
      const d = decode((set.contractSet === 1 ? feeVaultAbi : feeVaultV2Abi) as Abi, log);
      if (d) out.vault.push({ ...d, set });
    } else if (pms.has(log.address)) {
      const d = decode(poolManagerEvents as unknown as Abi, log);
      if (d) out.pm.push(d);
    } else {
      const d = decode(erc20Events as unknown as Abi, log);
      if (d) out.erc20.push(d);
    }
  }
  return out;
}

/** The Trade events of BNBench pools in a captured receipt, for the selector. */
export function listTrades(c: TradeCapture): { logIndex: number; token: string; isBuy: boolean }[] {
  return index(c)
    .hook.filter((d) => d.name === "Trade")
    .map((d) => ({ logIndex: d.log.logIndex, token: lc(d.args.token), isBuy: Boolean(d.args.isBuy) }));
}

const NAMES: Record<Exclude<FeeDestination, "total">, string> = {
  creator: "The creator",
  buyback: "The buyback budget",
  protocol: "BNBench",
  referrer: "The referrer",
};

/** `logIndex`: the hook's Trade event to explain; omitted: the only one, and an error when there are several. */
export function buildTradeReceipt(c: TradeCapture, logIndex?: number): TradeReceipt {
  const ix = index(c);
  const trades = ix.hook.filter((d) => d.name === "Trade");
  if (!trades.length) throw new TradeError("no_trade", "This transaction holds no trade of a BNBench pool on this network.");
  let trade = trades[0]!;
  if (logIndex === undefined) {
    if (trades.length > 1) throw new TradeError("ambiguous", "This transaction holds several BNBench trades: pick one by its log index.");
  } else {
    const found = trades.find((t) => t.log.logIndex === logIndex);
    if (!found) throw new TradeError("bad_index", "No BNBench trade has that log index in this transaction.");
    trade = found;
  }
  const set = trade.set;
  const token = lc(trade.args.token);
  const pool = c.pools[token];
  if (!pool) throw new TradeError("unknown_pool", "The pool of this trade is not a known BNBench launch.");

  const chainId = c.network.chainId;
  const block = c.block;
  const T = trade.log.logIndex;
  const isBuy = Boolean(trade.args.isBuy);
  const canonical = c.canonicalHash.toLowerCase() === c.receipt.blockHash.toLowerCase() && c.receipt.status === "success";
  const fresh: Freshness = { bsc: block, stale: false };
  const q = (raw: bigint | string): Amount => amount(raw, pool.quote, pool.quoteDecimals, pool.quoteSymbol);
  const coin = (raw: bigint | string): Amount => amount(raw, token, 18, pool.symbol);
  const logRef = (d: Decoded, event: string): SourceRef => ({
    kind: "bsc_log",
    chainId,
    txHash: c.receipt.transactionHash,
    logIndex: d.log.logIndex,
    address: d.log.address,
    event,
    blockNumber: block.blockNumber,
    blockHash: block.blockHash,
  });
  const ruleRef = (rule: string): SourceRef => ({ kind: "rule", rulesetId: RULESETS[set.contractSet], rule });
  const unknowns: TradeReceipt["unknowns"] = [];

  // ---- this trade's own logs: after the previous Trade or Buyback of any BNBench hook, up to the next Trade
  const boundaries = ix.hook.filter((d) => d.name === "Trade" || d.name === "Buyback").map((d) => d.log.logIndex);
  const start = Math.max(-1, ...boundaries.filter((i) => i < T));
  const nextTrade = Math.min(Number.MAX_SAFE_INTEGER, ...trades.map((t) => t.log.logIndex).filter((i) => i > T));
  const inSeg = (d: Decoded) => d.log.logIndex > start && d.log.logIndex < T;
  const inTail = (d: Decoded) => d.log.logIndex > T && d.log.logIndex < nextTrade;
  const quoteId = BigInt(pool.quote);
  const tokenId = BigInt(token);

  const swaps = ix.pm.filter((d) => d.name === "Swap" && lc(d.args.id) === pool.poolId.toLowerCase() && lc(d.args.sender) !== set.hook && inSeg(d));
  const swap = swaps.length === 1 ? swaps[0]! : null;
  const mints = ix.pm.filter((d) => d.name === "Transfer" && lc(d.args.from) === ZERO && lc(d.args.to) === set.hook && big(d.args.id) === quoteId && inSeg(d));
  const mint = mints.length === 1 ? mints[0]! : null;
  const accrueds = ix.vault.filter((d) => d.name === "Accrued" && lc(d.args.token) === token && inSeg(d));
  const accrued = accrueds.length === 1 ? accrueds[0]! : null;
  const referralEv = ix.hook.find((d) => d.name === "Referral" && lc(d.args.token) === token && inSeg(d)) ?? null;
  const buybackEv = ix.hook.find((d) => d.name === "Buyback" && lc(d.args.token) === token && inTail(d)) ?? null;
  const tailEnd = buybackEv ? buybackEv.log.logIndex : T;
  const inBuyback = (d: Decoded) => d.log.logIndex > T && d.log.logIndex < tailEnd;
  const hookSwap = ix.pm.find((d) => d.name === "Swap" && lc(d.args.id) === pool.poolId.toLowerCase() && lc(d.args.sender) === set.hook && inBuyback(d)) ?? null;
  const burn = ix.pm.find((d) => d.name === "Transfer" && lc(d.args.from) === set.hook && lc(d.args.to) === ZERO && big(d.args.id) === quoteId && inBuyback(d)) ?? null;
  const deadMint = ix.pm.find((d) => d.name === "Transfer" && lc(d.args.to) === DEAD && big(d.args.id) === tokenId && inBuyback(d)) ?? null;

  const evFee = big(trade.args.fee);
  const evQuote = big(trade.args.quoteAmount ?? trade.args.btcbAmount);
  const evToken = big(trade.args.tokenAmount);
  const evCreator = big(trade.args.creatorFee);
  const trader = lc(trade.args.trader);
  const poolQuote = swap ? abs(big(swap.args.amount1)) : null;
  const poolToken = swap ? abs(big(swap.args.amount0)) : null;
  const swapSender = swap ? lc(swap.args.sender) : "";
  const observedFee = mint ? big(mint.args.amount) : mints.length === 0 && accrueds.length === 0 ? 0n : null;

  // ---- path, from where the fee credit sits relative to the pool's Swap event
  let path: SwapPath | null = null;
  let pathEvidence = "";
  const feeLog = mint ?? accrued;
  if (swap && feeLog) {
    const before = feeLog.log.logIndex < swap.log.logIndex;
    path = isBuy ? (before ? "exactInBuy" : "exactOutBuy") : before ? "exactOutSell" : "exactInSell";
    pathEvidence = before
      ? `The fee was credited (log ${feeLog.log.logIndex}) before the pool's Swap event (log ${swap.log.logIndex}): the trader named the ${pool.quoteSymbol} amount.`
      : `The fee was credited (log ${feeLog.log.logIndex}) after the pool's Swap event (log ${swap.log.logIndex}): the trader named the coin amount.`;
  } else if (swap && observedFee === 0n) {
    pathEvidence = "No fee was credited in this trade, so the two ways of naming the amount cannot be told apart; the fee is zero either way.";
    unknowns.push({ field: "path", reason: "No fee credit in the transaction to place before or after the pool's Swap event." });
  } else {
    pathEvidence = "The pool's Swap event for this trade was not found exactly once in the transaction.";
    unknowns.push({ field: "path", reason: pathEvidence });
  }

  // ---- rates
  const elapsed = BigInt(Math.max(0, block.timestamp - pool.launchedAt));
  const exempt = swapSender !== "" && swapSender === pool.launchpad.toLowerCase();
  let sniper: bigint | null = null;
  let waiver: bigint | null = 0n;
  let waiverNote = "";
  let seller: string | null = null;
  let total: bigint | null = null;
  let ruleProblem: string | null = null;
  try {
    sniper = sniperBps({ sniperFeeBps: BigInt(pool.sniperFeeBps), sniperDuration: BigInt(pool.sniperDuration), elapsed, isBuy, exempt });
  } catch (e) {
    ruleProblem = (e as Error).message;
  }

  const hist = c.history;
  const histClean = hist.changedEarlierInBlock === false;
  if (set.contractSet === 2 && path === "exactInSell" && pool.sitterDiscountBps > 0 && pool.creatorFeeBps > 0) {
    const routerTrusted = swapSender ? (hist.sitterRouters[swapSender] ?? null) : null;
    // BNBenchRouterV2 names the wallet it pulls the sold coins from; that pull is the coin's own Transfer into the PoolManager.
    const pull = ix.erc20.find((d) => d.log.address === token && lc(d.args.to) === set.poolManager && d.log.logIndex > T && d.log.logIndex < nextTrade);
    seller = pull ? lc(pull.args.from) : null;
    if (routerTrusted === false) {
      waiver = 0n;
      waiverNote = "The swap came through a router that is not listed as trusted to name the seller, so no seat-time discount applies.";
    } else if (routerTrusted === true && seller && histClean) {
      const seat = hist.seats[`${token}:${seller}`];
      if (seat && seat.seatedSince !== null && seat.balance !== null) {
        const eligible = seat.seatedSince !== 0 && seat.seatedSince < block.timestamp && BigInt(seat.balance) >= evToken;
        waiver = sitterWaiverBps({
          creatorFeeBps: BigInt(pool.creatorFeeBps),
          sitterDiscountBps: BigInt(pool.sitterDiscountBps),
          seatSeconds: BigInt(Math.max(0, block.timestamp - seat.seatedSince)),
          eligible,
        });
        waiverNote = `Seat read at block ${hist.atBlock}: seated since ${seat.seatedSince}, balance ${seat.balance}.`;
      } else waiver = null;
    } else waiver = null;
    if (waiver === null) {
      const why =
        routerTrusted === null
          ? "whether the router was trusted to name the seller at that block could not be read"
          : !seller
            ? "the seller's wallet could not be identified from the transaction's logs"
            : !histClean
              ? "the seller's seat or the hook's settings may have changed earlier in the same block"
              : `the node keeps no state for block ${hist.atBlock}`;
      unknowns.push({ field: "rates.waiverBps", reason: `The seller's seat time at the moment of the sale could not be reconstructed: ${why}.` });
    }
  }

  // An unread waiver is narrowed from the fee itself: which whole-bps discount, within the pool's cap, gives exactly this fee.
  let waiverInferred = false;
  if (waiver === null && sniper !== null && poolQuote !== null && observedFee !== null) {
    const cap = (BigInt(pool.creatorFeeBps) * BigInt(pool.sitterDiscountBps)) / 10_000n;
    const fits: bigint[] = [];
    for (let w = 0n; w <= cap; w++) {
      const t = totalBps({ creatorFeeBps: BigInt(pool.creatorFeeBps), waiverBps: w, sniperBps: sniper });
      if (feeOn("exactInSell", poolQuote, t) === observedFee) fits.push(w);
    }
    if (fits.length === 1) {
      waiver = fits[0]!;
      waiverInferred = true;
      waiverNote = `Inferred: ${waiver} bps is the only discount within the pool's cap of ${cap} bps that gives the fee charged. It was not read from the seller's seat.`;
    }
  }
  if (sniper !== null && waiver !== null) {
    try {
      total = totalBps({ creatorFeeBps: BigInt(pool.creatorFeeBps), waiverBps: waiver, sniperBps: sniper });
    } catch (e) {
      ruleProblem = (e as Error).message;
    }
  }

  // ---- referral
  const obsReferrer = accrued && set.contractSet === 2 ? lc(accrued.args.referrer) : ZERO;
  const hasReferrer = obsReferrer !== ZERO;
  let referralShare: bigint | null = set.contractSet === 1 ? 0n : null;
  if (set.contractSet === 2) {
    if (hist.referralShareBps !== null && histClean) referralShare = BigInt(hist.referralShareBps);
    else if (!hasReferrer) referralShare = 0n; // no referrer: the share does not enter the split
    else unknowns.push({ field: "rates.referralShareBps", reason: `The referrers' share in force at block ${hist.atBlock} could not be read from the node.` });
  }

  // ---- fee base and the expected split
  let feeBase: bigint | null = null;
  if (path && poolQuote !== null) {
    if (path === "exactOutBuy" || path === "exactInSell") feeBase = poolQuote;
    else if (observedFee !== null) feeBase = path === "exactInBuy" ? poolQuote + observedFee : poolQuote - observedFee;
  }
  let expected: Allocation | null = null;
  if (path && feeBase !== null && feeBase >= 0n && total !== null && sniper !== null) {
    try {
      const fee = feeOn(path, feeBase, total);
      expected =
        set.contractSet === 1
          ? allocateV1({ fee, totalBps: total, sniperBps: sniper, buyback: pool.buybackShareBps === 10_000 })
          : allocateV2({
              fee,
              totalBps: total,
              sniperBps: sniper,
              buybackShareBps: BigInt(pool.buybackShareBps),
              referralShareBps: referralShare ?? 0n,
              hasReferrer,
            });
    } catch (e) {
      if (e instanceof RuleError) ruleProblem = e.message;
      else throw e;
    }
  } else if (!path && observedFee === 0n && poolQuote === 0n) {
    expected = { fee: 0n, protocol: 0n, creator: 0n, buyback: 0n, protocolNet: 0n, referral: 0n };
  }
  if (ruleProblem) unknowns.push({ field: "expected", reason: `The pool's terms are outside what the rules accept: ${ruleProblem}.` });
  const referralKnown = expected !== null && (referralShare !== null || !hasReferrer);

  // ---- observed split
  const obsCreator = accrued ? big(accrued.args.creatorAmount) : observedFee === 0n ? 0n : null;
  const obsProtocol = accrued ? big(accrued.args.protocolAmount) : observedFee === 0n ? 0n : null;
  const obsReferral = accrued ? (set.contractSet === 2 ? big(accrued.args.referralAmount) : 0n) : observedFee === 0n ? 0n : null;
  const obsBudget = observedFee !== null && obsCreator !== null && obsProtocol !== null && obsReferral !== null ? observedFee - obsCreator - obsProtocol - obsReferral : null;

  const row = (destination: FeeDestination, recipient: string | null, e: bigint | null, o: bigint | null, sources: SourceRef[], note?: string): ReceiptRow => {
    let result: CheckResult = e === null || o === null ? "unknown" : e === o ? "pass" : "mismatch";
    if (!canonical) result = "unknown";
    return {
      destination,
      recipient,
      expected: e === null ? null : q(e),
      observed: o === null ? null : q(o),
      difference: e === null || o === null ? null : (o - e).toString(),
      result,
      sources,
      ...(note ? { note } : {}),
    };
  };
  const accruedRef = accrued ? [logRef(accrued, "Accrued")] : [];
  const mintRef = mint ? [logRef(mint, "Transfer (claim minted to the hook)")] : [];
  const missing = "The fee vault's Accrued event for this trade was not found exactly once in the transaction.";
  const rows: ReceiptRow[] = [
    row("creator", pool.creator, expected?.creator ?? null, obsCreator, accruedRef, accrued || observedFee === 0n ? undefined : missing),
    row(
      "buyback",
      null,
      expected?.buyback ?? null,
      obsBudget,
      [...mintRef, ...accruedRef],
      "Observed as the fee minted to the hook less everything the vault credited: the hook keeps that much to buy the coin back.",
    ),
    row(
      "protocol",
      null,
      referralKnown ? (expected?.protocolNet ?? null) : null,
      obsProtocol,
      accruedRef,
      referralKnown ? undefined : "The referrers' share at that block is unknown, so the split between BNBench and the referrer cannot be given.",
    ),
    row("referrer", hasReferrer ? obsReferrer : null, referralKnown ? (expected?.referral ?? null) : null, obsReferral, [
      ...accruedRef,
      ...(referralEv ? [logRef(referralEv, "Referral")] : []),
    ]),
    row("total", null, expected?.fee ?? null, observedFee, mintRef, mint || observedFee === 0n ? undefined : "The fee claim minted to the hook for this trade was not found exactly once."),
  ];

  // ---- the first difference, in words
  const diffs = rows.filter((r) => r.destination !== "total" && r.result === "mismatch");
  const sentences = diffs.map((r) => {
    const d = BigInt(r.difference!);
    const n = abs(d);
    const unit = n === 1n ? "unit" : "units";
    const who = NAMES[r.destination as Exclude<FeeDestination, "total">];
    return d < 0n ? `${who} received ${n} ${unit} too little.` : `${who} received ${n} extra ${unit}.`;
  });
  const totalRow = rows[4]!;
  if (totalRow.result === "mismatch") {
    const d = BigInt(totalRow.difference!);
    sentences.unshift(`The fee charged is ${abs(d)} ${abs(d) === 1n ? "unit" : "units"} ${d > 0n ? "more" : "less"} than the pool's rules give.`);
  }
  const firstDifference = sentences.length ? sentences.join(" ") : null;

  // ---- buyback: budget, what the hook's own swap spent, what stays, coins locked
  let buyback: TradeReceipt["buyback"] = null;
  if (obsBudget !== null && (obsBudget !== 0n || buybackEv)) {
    const spent = hookSwap ? abs(big(hookSwap.args.amount1)) : buybackEv ? big(buybackEv.args.quoteAmount ?? buybackEv.args.btcbAmount) : null;
    const locked = deadMint ? big(deadMint.args.amount) : buybackEv ? big(buybackEv.args.tokenAmount) : null;
    buyback = {
      budget: q(obsBudget),
      spent: spent === null ? null : q(spent),
      residual: spent === null ? null : q(obsBudget - spent),
      coinsLocked: locked === null ? null : coin(locked),
    };
    if (spent === null) unknowns.push({ field: "buyback.spent", reason: "The hook's own swap for the buyback was not found after the trade." });
  }

  // ---- checks
  const checks: Check[] = [];
  const baseScope = "This one trade, in this one transaction. Fees of other pools, gas and any relay or aggregator fee are not part of it.";
  const push = (ck: Parameters<typeof mkCheck>[0]) => checks.push(mkCheck(ck));
  const txRef: SourceRef = { kind: "bsc_tx", chainId, txHash: c.receipt.transactionHash, blockNumber: block.blockNumber, blockHash: block.blockHash };

  push({
    id: "trade.receipt",
    section: "trade",
    claim: "The transaction succeeded and its block is part of the chain",
    method: "onchain",
    result: canonical ? "pass" : c.receipt.status !== "success" ? "mismatch" : "unknown",
    reason: canonical ? undefined : c.receipt.status !== "success" ? "The transaction reverted." : "The block this receipt names is no longer the block at that height: the chain reorganised. Ask again.",
    reasonCode: canonical ? undefined : c.receipt.status !== "success" ? "reverted" : "reorged",
    expected: vHash(c.receipt.blockHash),
    observed: vHash(c.canonicalHash),
    scope: "The receipt's block hash against the node's block at the same height when the receipt was read.",
    freshness: fresh,
    sources: [txRef],
    inputs: { tx: c.receipt.transactionHash, status: c.receipt.status, blockHash: c.receipt.blockHash, canonical: c.canonicalHash },
  });
  push({
    id: "trade.pool",
    section: "trade",
    claim: "The trade went through this coin's own pool",
    method: "onchain",
    result: swap ? "pass" : "unknown",
    reason: swap ? undefined : `The PoolManager's Swap event for pool ${pool.poolId} was found ${swaps.length} times before the hook's Trade event, not once.`,
    reasonCode: swap ? undefined : "swap_not_isolated",
    expected: vHash(pool.poolId),
    observed: swap ? vHash(lc(swap.args.id)) : undefined,
    scope: "The Swap event emitted by the PoolManager named in the deployment registry, for the pool id registered at this coin's launch.",
    freshness: fresh,
    sources: swap ? [logRef(swap, "Swap"), logRef(trade, "Trade")] : [logRef(trade, "Trade")],
    inputs: { poolId: pool.poolId, swaps: swaps.map((s) => s.log.logIndex), trade: T },
  });
  push({
    id: "trade.fee_total",
    section: "trade",
    claim: "The fee charged is what the pool's launch terms give for this trade",
    method: "onchain",
    expected: expected ? vAmount(q(expected.fee)) : undefined,
    observed: observedFee !== null ? vAmount(q(observedFee)) : undefined,
    reason: expected ? undefined : (unknowns[0]?.reason ?? "The expected fee could not be computed."),
    reasonCode: expected ? undefined : "expected_unknown",
    assumptions: [
      "The pool's rates are those logged when it was registered at launch; the surcharge uses this block's time and the launch block's time.",
      ...(path === "exactInBuy" || path === "exactOutSell"
        ? ["The amount the trader named is the pool's own amount plus or minus the fee minted. A fee is accepted only if it is exactly the rule's fee on that amount."]
        : []),
      ...(waiverInferred ? [waiverNote] : []),
    ],
    scope: baseScope,
    freshness: fresh,
    sources: [...mintRef, ...(swap ? [logRef(swap, "Swap")] : []), ruleRef("feeOn")],
    inputs: { path, feeBase: feeBase?.toString() ?? null, total: total?.toString() ?? null, sniper: sniper?.toString() ?? null, waiver: waiver?.toString() ?? null, observedFee: observedFee?.toString() ?? null },
  });
  const destCheck = (id: string, claim: string, r: ReceiptRow, rule: string) =>
    push({
      id,
      section: "trade",
      claim,
      method: "onchain",
      expected: r.expected ? vAmount(r.expected) : undefined,
      observed: r.observed ? vAmount(r.observed) : undefined,
      reason: r.expected && r.observed ? undefined : (r.note ?? "An input for this amount could not be read."),
      reasonCode: r.expected && r.observed ? undefined : "input_missing",
      scope: baseScope,
      freshness: fresh,
      sources: [...r.sources, ruleRef(rule)],
      inputs: { expected: r.expected?.raw ?? null, observed: r.observed?.raw ?? null, destination: r.destination },
    });
  destCheck("trade.creator", "The creator was credited the creator's part of the fee", rows[0]!, set.contractSet === 1 ? "allocateV1" : "allocateV2");
  destCheck("trade.buyback_budget", "The part of the fee kept to buy the coin back is the pool's buyback share", rows[1]!, set.contractSet === 1 ? "allocateV1" : "allocateV2");
  destCheck("trade.protocol", "BNBench was credited the protocol's part, less any referral", rows[2]!, "protocolPart");
  if (set.contractSet === 2) destCheck("trade.referrer", "The referrer was credited its share, out of the protocol's part", rows[3]!, "allocateV2");

  push({
    id: "trade.hook_event",
    section: "trade",
    claim: "The hook's own Trade event reports the same fee and creator credit as the PoolManager and the fee vault",
    method: "onchain",
    result: observedFee === null || obsCreator === null ? "unknown" : evFee === observedFee && evCreator === obsCreator ? "pass" : "mismatch",
    expected: observedFee !== null ? vAmount(q(observedFee)) : undefined,
    observed: vAmount(q(evFee)),
    reason:
      observedFee === null || obsCreator === null
        ? "The claim mint or the vault's Accrued event was not found."
        : evFee === observedFee && evCreator === obsCreator
          ? undefined
          : `Trade event: fee ${evFee}, creator ${evCreator}. PoolManager and vault: fee ${observedFee}, creator ${obsCreator}.`,
    scope: "A cross-check between three emitters. The site's activity list is built from the hook's event.",
    freshness: fresh,
    sources: [logRef(trade, "Trade"), ...mintRef, ...accruedRef],
    inputs: { evFee: evFee.toString(), evCreator: evCreator.toString(), observedFee: observedFee?.toString() ?? null, obsCreator: obsCreator?.toString() ?? null },
  });
  if (poolQuote !== null && observedFee !== null && poolToken !== null) {
    const paid = isBuy ? poolQuote + observedFee : poolQuote - observedFee;
    push({
      id: "trade.amounts",
      section: "trade",
      claim: isBuy ? "What the trader paid is the pool's amount plus the fee" : "What the trader received is the pool's amount less the fee",
      method: "onchain",
      result: paid === evQuote && poolToken === evToken ? "pass" : "mismatch",
      expected: vAmount(q(paid)),
      observed: vAmount(q(evQuote)),
      scope: "The hook's Trade event against the PoolManager's Swap event and the fee claim.",
      freshness: fresh,
      sources: [logRef(trade, "Trade"), logRef(swap!, "Swap"), ...mintRef],
      inputs: { paid: paid.toString(), evQuote: evQuote.toString(), poolToken: poolToken.toString(), evToken: evToken.toString() },
    });
  }
  if (buyback) {
    const evSpent = buybackEv ? big(buybackEv.args.quoteAmount ?? buybackEv.args.btcbAmount) : null;
    const evGot = buybackEv ? big(buybackEv.args.tokenAmount) : null;
    const pmSpent = hookSwap ? abs(big(hookSwap.args.amount1)) : null;
    const burned = burn ? big(burn.args.amount) : null;
    const locked = deadMint ? big(deadMint.args.amount) : evGot === 0n ? 0n : null;
    const all = evSpent !== null && pmSpent !== null && burned !== null && locked !== null && evGot !== null;
    const agree = all && evSpent === pmSpent && pmSpent === burned && locked === evGot;
    const within = pmSpent !== null && obsBudget !== null && pmSpent <= obsBudget;
    push({
      id: "trade.buyback_spent",
      section: "trade",
      claim: "The buyback spent no more than its budget, and the coins it bought are locked as the dead address's claim",
      method: "onchain",
      result: !all ? "unknown" : agree && within ? "pass" : "mismatch",
      expected: obsBudget !== null ? vAmount(q(obsBudget)) : undefined,
      observed: pmSpent !== null ? vAmount(q(pmSpent)) : undefined,
      reason: !all ? "The hook's swap, the claim burn or the claim mint to the dead address was not found after the trade." : agree && within ? undefined : `Spent ${pmSpent}, burned ${burned}, event says ${evSpent}; locked ${locked}, event says ${evGot}; budget ${obsBudget}.`,
      assumptions: ["Locked coins stay in the total supply: they are held by the PoolManager as a claim of an address nobody controls, not burned."],
      scope: "Budget not spent stays in the fee vault and is credited to nobody. A wallet balance of the dead address does not show these coins: they are a PoolManager claim.",
      freshness: fresh,
      sources: [...(hookSwap ? [logRef(hookSwap, "Swap (by the hook)")] : []), ...(burn ? [logRef(burn, "Transfer (claim burned)")] : []), ...(deadMint ? [logRef(deadMint, "Transfer (claim minted to the dead address)")] : []), ...(buybackEv ? [logRef(buybackEv, "Buyback")] : [])],
      inputs: { budget: obsBudget?.toString() ?? null, pmSpent: pmSpent?.toString() ?? null, burned: burned?.toString() ?? null, locked: locked?.toString() ?? null, evSpent: evSpent?.toString() ?? null, evGot: evGot?.toString() ?? null },
    });
  }
  if (set.contractSet === 2 && !isBuy && pool.sitterDiscountBps > 0) {
    const known = waiver !== null && !waiverInferred;
    push({
      id: "trade.sitter_discount",
      section: "trade",
      claim: "The seat-time discount on this sale is what the seller's seat gives, and it lowers the creator's part only",
      method: "onchain",
      result: path !== "exactInSell" ? "not_applicable" : known ? (rows[4]!.result === "pass" ? "pass" : rows[4]!.result === "mismatch" ? "mismatch" : "unknown") : "unknown",
      expected: known ? vInt(waiver!, "bps") : undefined,
      observed: waiverInferred ? vInt(waiver!, "bps") : undefined,
      reason:
        path !== "exactInSell"
          ? "A sale that names the amount to receive gets no seat-time discount."
          : known
            ? undefined
            : (unknowns.find((u) => u.field === "rates.waiverBps")?.reason ?? "The seller's seat could not be read.") + (waiverInferred ? ` ${waiverNote}` : ""),
      reasonCode: path !== "exactInSell" ? "path_without_discount" : known ? undefined : "seat_unknown",
      assumptions: known ? [waiverNote] : [],
      scope: "The seat is the seller's wallet state just before the block of the sale; a change earlier in the same block makes it unknown.",
      freshness: fresh,
      sources: [ruleRef("sitterWaiverBps"), ...(seller ? [{ kind: "bsc_call", chainId, address: token, call: `seatedSince(${seller}), balanceOf(${seller})`, blockNumber: hist.atBlock, blockHash: "" } as SourceRef] : [])],
      inputs: { seller, waiver: waiver?.toString() ?? null, inferred: waiverInferred, seat: seller ? (hist.seats[`${token}:${seller}`] ?? null) : null, router: swapSender, trusted: hist.sitterRouters[swapSender] ?? null },
    });
  }

  // A receipt from a block that is no longer canonical proves nothing about the chain as it is.
  const finalChecks = canonical
    ? checks
    : checks.map((ck) => (ck.id === "trade.receipt" || ck.result === "not_applicable" ? ck : { ...ck, result: "unknown" as CheckResult, reason: "The receipt's block is no longer part of the chain.", reasonCode: "reorged" }));

  // ---- what is not part of this fee
  const outside: TradeReceipt["outside"] = [{ label: "Network fee (gas)", note: "Paid in BNB to the chain's validators by the sender of the transaction." }];
  const known = new Set(c.sets.flatMap((s) => [s.router, s.launchpad]));
  if (c.tx.to && !known.has(c.tx.to.toLowerCase())) {
    outside.push({ label: "Another contract in front", note: `The transaction was sent to ${c.tx.to.toLowerCase()}, not to a BNBench router. Anything that contract charges (a relay or aggregator fee) is not in this receipt.` });
  }
  if (BigInt(c.tx.value || "0") > 0n) outside.push({ label: "BNB conversion", note: "The transaction carried BNB. Changing BNB to or from BTCB happens on another exchange's pool, with that pool's own fee." });
  const others = trades.filter((t) => t.log.logIndex !== T);
  if (others.length) outside.push({ label: "Other BNBench trades in this transaction", note: `This transaction also traded ${others.length === 1 ? "another BNBench pool" : `${others.length} other BNBench pools`}; each has its own fee and its own receipt.` });

  const sorted = sortChecks(finalChecks);
  const body: Omit<TradeReceipt, "generatedAt" | "digest"> = {
    schema: "caliper-trade/1",
    rulesetId: RULESETS[set.contractSet],
    network: c.network,
    token,
    symbol: pool.symbol,
    contractSet: set.contractSet,
    txHash: c.receipt.transactionHash.toLowerCase(),
    logIndex: T,
    block,
    siblings: trades.filter((t) => t.log.logIndex !== T).map((t) => ({ logIndex: t.log.logIndex, token: lc(t.args.token), isBuy: Boolean(t.args.isBuy) })),
    isBuy,
    path,
    pathEvidence,
    trader,
    swapSender,
    exemptFromSurcharge: exempt,
    quote: q(0n),
    quoteAmount: q(evQuote),
    tokenAmount: coin(evToken),
    feeBase: feeBase === null ? null : q(feeBase),
    rates: {
      creatorBps: waiver === null ? null : pool.creatorFeeBps - Number(waiver),
      protocolBps: 25,
      sniperBps: sniper === null ? null : Number(sniper),
      waiverBps: waiver === null ? null : Number(waiver),
      totalBps: total === null ? null : Number(total),
      referralShareBps: referralShare === null ? null : Number(referralShare),
      elapsedSeconds: Number(elapsed),
    },
    rows,
    buyback,
    outside,
    firstDifference: canonical ? firstDifference : null,
    checks: sorted,
    summary: summarize(sorted),
    unknowns,
  };
  return { ...body, generatedAt: c.capturedAt, digest: digestOf(body) };
}
