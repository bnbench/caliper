/**
 * The Bitcoin side of one coin: what the bridge owes, what it holds, and
 * whether BSC and Bitcoin tell the same story. A pure function of one capture.
 *
 * Three kinds of input, never mixed up in a check's sources:
 *   chain  : `RuneBridge.coins / stats / paused` and the coin's `balanceOf(bridge)`, all at `state.head`
 *   index  : BNBench's own Bitcoin tracker and request tables (`bnbench_index`). Not independent of BNBench
 *   outside: the custody look on public explorers (`btc_explorer`), with its own time
 * BSC and Bitcoin are two checkpoints, each with its own freshness. They are never one snapshot.
 *
 * How a crossing moves through the states, as BNBench's bridge services write them (read 2026-12-30):
 *
 *   To Bitcoin (table `withdrawals`, bridge counter in brackets)
 *     Pending          the bridge emitted WithdrawalRequested: coins locked [pending += amount].
 *                      The Runes are in custody.
 *     RefundRequested  the withdrawer cannot pay it (bad address). Runes in custody, coins still [pending].
 *     Batched          the withdrawer signed a batch, recorded it (`btc_txs` signed), broadcast it
 *                      (`btc_txs` broadcast) and then marked the request. Coins still [pending].
 *                      While the batch is unconfirmed the tracker still counts the Runes in custody: it reads
 *                      blocks only. The moment the batch is in a block the tracker, in ONE database
 *                      transaction, spends the custody outputs, records the recipients' outputs and sets
 *                      `btc_txs.status = confirmed`. From then until `markSent` lands, the Runes are outside
 *                      custody while BSC still says pending: `batchConfirmed` is exactly that window.
 *     Sent             the attester saw Batched + confirmed and called `markSent` [pending -= a, sent += a],
 *                      then wrote the row. A few seconds can pass between the call and the row.
 *     Refunded         the attester called `refund` [pending -= a, refunded += a]. Never after a batch was signed.
 *
 *   To BSC (table `deposits`)
 *     Seen       the deposit transaction is in a block: the Runes are on a custody output. Nothing on BSC yet.
 *     Confirmed  it has the confirmations the bridge waits for. Still nothing on BSC.
 *     Released   the attester called `release` [released += units * scale], then wrote the row.
 *     Skipped    no valid memo: the Runes stay in custody and nobody is owed coins for them.
 *
 * So, in raw token units, with W = batches confirmed but not marked, D = deposits in custody not released,
 * S = skipped deposits and B = units missing from the issued supply (burned):
 *
 *     sent - released  =  (outside custody + D + S + B - W) * scale
 *
 * W and D are in flight: each names a request and ends by itself. Because the chain was read at one block and
 * the index a moment apart, an in-flight item may already have settled on chain; the reconciliation therefore
 * accepts any subset of the listed in-flight items, and names the ones it used. S and B never end: they are
 * always counted and always named. What no listed item explains is a mismatch with its exact size, whatever
 * else is in flight.
 *
 * None of this says anything about what custody or the attester will do next, or whether the attester's
 * reports are true. It compares counters and balances that exist now.
 */
import type { CoinCapture } from "./capture.js";
import { amount, mkCheck, vAmount, vBool, vInt, vText } from "./check.js";
import type { Amount, BscCheckpoint, BtcCheckpoint, Check, CheckResult, Freshness, InFlightItem, ReserveFigures, SourceRef, Value } from "./types.js";
import { reconcile, unitScale, UnitError } from "./units.js";

export interface ReserveSection {
  reserves: ReserveFigures;
  checks: Check[];
}

/** When an input is too old for a check to pass or fail on it. */
export const STALE_POLICY = {
  /** Age of the BSC block the reads were made at, seconds. */
  bscHeadSeconds: 300,
  /** Time since BNBench's Bitcoin tracker last advanced, seconds. A Bitcoin block can take an hour. */
  btcTrackerSeconds: 90 * 60,
  /** Blocks BNBench's BSC index may be behind the block the reads were made at. */
  bscCursorBlocks: 400,
  /** Age of the outside custody look, seconds. It runs every five minutes. */
  explorerSeconds: 30 * 60,
} as const;

/** In-flight items the subset search will try exhaustively; above this only "all" and "none" are tried. */
/** Rune units etched for every coin: 1,000,000,000 Runes at divisibility 6 (`RUNE_PREMINE` in the contracts' Constants). */
const RUNE_PREMINE = 10n ** 15n;

const MAX_SUBSET_ITEMS = 16;

const SECTION = "reserves" as const;

const big = (s: string | null | undefined): bigint | null => {
  if (s === null || s === undefined || !/^\d+$/.test(s)) return null;
  return BigInt(s);
};

const short = (h: string) => (h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);

type Side = "bsc" | "btc" | "index";

export function buildReserveSection(c: CoinCapture): ReserveSection {
  const now = c.capturedAt;
  const { state, set } = c;
  const head = state.head;
  const b = c.index.bitcoin;
  const token = c.token.toLowerCase();
  const symbol = c.index.coin.symbol;
  const chainId = c.network.chainId;
  const failed = (path: string) => (state.failed[path] ? ` The node answered: ${state.failed[path]}` : "");

  // ---------------------------------------------------------------- freshness, one side at a time
  const btcCp: BtcCheckpoint | undefined = b.tip ? { network: b.network, height: b.tip.height, blockHash: b.tip.blockHash, seenAt: b.tip.seenAt } : undefined;
  const staleBy: Record<Side, string | null> = { bsc: null, btc: null, index: null };
  const bscAge = now - head.timestamp;
  if (bscAge > STALE_POLICY.bscHeadSeconds) staleBy.bsc = `The BSC block these reads were made at is ${bscAge} seconds old.`;
  if (b.tip) {
    const btcAge = now - b.tip.seenAt;
    if (btcAge > STALE_POLICY.btcTrackerSeconds) staleBy.btc = `BNBench's Bitcoin tracker last advanced ${Math.floor(btcAge / 60)} minutes ago.`;
  }
  if (b.bscCursor) {
    const behind = head.blockNumber - b.bscCursor.block;
    if (behind > STALE_POLICY.bscCursorBlocks) staleBy.index = `BNBench's BSC index is ${behind} blocks behind the block these reads were made at.`;
  }
  /** The tracker's rows disagree about its own tip: a block was undone or replaced while they were read. */
  const btcInconsistent = Boolean(b.tip && b.tipRowHash !== undefined && b.tipRowHash !== null && b.tipRowHash.toLowerCase() !== b.tip.blockHash.toLowerCase());

  const fresh = (sides: Side[]): Freshness => {
    const reasons = sides.map((s) => staleBy[s]).filter((r): r is string => r !== null);
    const f: Freshness = { stale: reasons.length > 0 };
    if (sides.includes("bsc") || sides.includes("index")) f.bsc = head;
    if (sides.includes("btc") && btcCp) f.btc = btcCp;
    if (reasons.length) f.staleReason = reasons.join(" ");
    return f;
  };

  // ---------------------------------------------------------------- sources
  const call = (address: string, what: string): SourceRef => ({ kind: "bsc_call", chainId, address: address.toLowerCase(), call: what, blockNumber: head.blockNumber, blockHash: head.blockHash });
  const idx = (table: string, note: string): SourceRef => ({ kind: "bnbench_index", table, note });
  const srcCoins = call(set.bridge, `coins(${token})`);
  const srcStats = call(set.bridge, `stats(${token})`);
  const srcBalance = call(token, `balanceOf(${set.bridge})`);
  const srcTracker = idx("rune_coins", "Rune units on unspent outputs, by BNBench's Bitcoin tracker; custody is the outputs paying the custody address");
  const srcRequests = idx("withdrawals, deposits, btc_txs", "bridge requests that are not finished, and the state of their Bitcoin transactions");

  const ASSUME_TRACKER = "The Rune figures come from BNBench's own Bitcoin tracker. It is not independent of BNBench.";
  const ASSUME_NOW = "This compares counters and balances as they are now. It says nothing about what custody or the attester will do next, or whether the attester's reports are true.";
  const TWO_CHAINS = "BSC and Bitcoin were read at the two checkpoints listed. They are not one snapshot.";

  // ---------------------------------------------------------------- inputs
  const coin = state.bridge.coin;
  const stats = state.bridge.stats;
  const decimals = state.token.decimals;
  const div = b.runeDivisibility;
  const registered = coin?.registered === true;
  const linked = coin?.enabled === true;
  const chainRuneId = coin && linked ? `${coin.runeBlock}:${coin.runeTx}` : null;
  const runeAsset = `rune:${chainRuneId ?? b.runeId ?? "unlinked"}`;

  let scaleExpected: bigint | null = null;
  if (decimals !== null) {
    try {
      scaleExpected = unitScale(decimals, div);
    } catch (e) {
      if (!(e instanceof UnitError)) throw e;
    }
  }
  const scaleOnChain = registered ? big(coin!.unitScale) : null;
  /** The scale every conversion below uses: the bridge's own, and only when it is the right one. */
  const scale = scaleOnChain !== null && scaleExpected !== null && scaleOnChain === scaleExpected && scaleOnChain > 0n ? scaleOnChain : null;

  const tokens = (raw: bigint): Amount => amount(raw, token, decimals ?? 18, symbol);
  const runes = (raw: bigint): Amount => amount(raw, runeAsset, div, b.runeName ?? undefined);

  const st = stats
    ? { locked: big(stats.locked), sent: big(stats.sent), refunded: big(stats.refunded), released: big(stats.released), pending: big(stats.pending) }
    : null;
  const statsOk = st !== null && Object.values(st).every((v) => v !== null);
  const balance = big(state.token.balanceOfBridge);
  const totalSupply = big(state.token.totalSupply);
  const indexed = big(b.indexedUnits);
  const custody = big(b.custodyUnits);
  /** Rune units etched: the coin's whole supply in Rune units when the chain gave it, else the protocol constant. */
  const premine = totalSupply !== null && scale !== null && totalSupply % scale === 0n ? totalSupply / scale : RUNE_PREMINE;

  // ---------------------------------------------------------------- requests in flight, each counted once
  let duplicateConflict: string | null = null;
  const wSeen = new Map<number, CoinCapture["index"]["bitcoin"]["withdrawals"][number]>();
  for (const w of b.withdrawals) {
    const prev = wSeen.get(w.seq);
    if (!prev) wSeen.set(w.seq, w);
    else if (prev.amount !== w.amount || prev.status !== w.status || prev.batchTxid !== w.batchTxid || prev.batchConfirmed !== w.batchConfirmed)
      duplicateConflict = `Request #${w.seq} to Bitcoin is listed twice with different contents.`;
  }
  const dSeen = new Map<string, CoinCapture["index"]["bitcoin"]["deposits"][number]>();
  for (const d of b.deposits) {
    const id = `${d.txid}:${d.vout}`;
    const prev = dSeen.get(id);
    if (!prev) dSeen.set(id, d);
    else if (prev.units !== d.units || prev.status !== d.status) duplicateConflict = `Deposit ${short(id)} is listed twice with different contents.`;
  }
  const sSeen = new Map<string, NonNullable<CoinCapture["index"]["bitcoin"]["skippedDeposits"]>[number]>();
  for (const s of b.skippedDeposits ?? []) if (!sSeen.has(`${s.txid}:${s.vout}`)) sSeen.set(`${s.txid}:${s.vout}`, s);
  const withdrawals = [...wSeen.values()].sort((x, y) => x.seq - y.seq);
  const deposits = [...dSeen.values()].sort((x, y) => (x.txid === y.txid ? x.vout - y.vout : x.txid < y.txid ? -1 : 1));
  const skipped = [...sSeen.values()];

  const inFlight: InFlightItem[] = [];
  for (const w of withdrawals) {
    const a = big(w.amount) ?? 0n;
    inFlight.push({
      direction: "to_bitcoin",
      id: String(w.seq),
      status: w.status === "Batched" ? (w.batchConfirmed ? "Batched, confirmed on Bitcoin, not yet marked sent" : `Batched, ${w.batchStatus ?? "broadcast"}, not yet in a block`) : w.status,
      tokenUnits: a.toString(),
      runeUnits: scale && a % scale === 0n ? (a / scale).toString() : "0",
      btcTxid: w.batchTxid,
      bscTx: w.requestedTx,
    });
  }
  for (const d of deposits) {
    const u = big(d.units) ?? 0n;
    inFlight.push({
      direction: "to_bsc",
      id: `${d.txid}:${d.vout}`,
      status: d.status === "Seen" ? `Seen, waiting for ${b.depositConfirmations} confirmations` : `${d.status}, not yet released`,
      tokenUnits: scale ? (u * scale).toString() : "0",
      runeUnits: u.toString(),
      btcTxid: d.txid,
      bscTx: null,
    });
  }

  // ---------------------------------------------------------------- gates shared by several checks
  interface Gate {
    result: CheckResult;
    reason: string;
    reasonCode: string;
  }
  /** Why a check that needs the linked Rune cannot run yet, or null. */
  const lifecycleGate = (): Gate | null => {
    if (!coin) return { result: "unknown", reasonCode: "bridge_unread", reason: `The bridge's record of this coin could not be read.${failed("bridge.coin")}` };
    if (!registered) return { result: "pending", reasonCode: "bridge_not_registered", reason: "The coin is not registered with the bridge yet, so nothing can cross." };
    if (!linked) return { result: "pending", reasonCode: "rune_not_linked", reason: "The coin's Rune is not linked on the bridge yet, so nothing can cross." };
    return null;
  };
  const staleGate = (sides: Side[]): Gate | null => {
    const reasons = sides.map((s) => staleBy[s]).filter((r): r is string => r !== null);
    return reasons.length ? { result: "unknown", reasonCode: "stale_inputs", reason: reasons.join(" ") } : null;
  };
  const btcGate = (): Gate | null => {
    if (!b.tip) return { result: "unknown", reasonCode: "tracker_no_tip", reason: "BNBench's Bitcoin tracker has no tip recorded." };
    if (btcInconsistent)
      return {
        result: "unknown",
        reasonCode: "btc_index_inconsistent",
        reason: `The tracker's tip (${short(b.tip.blockHash)}) and its own block row at height ${b.tip.height} (${short(b.tipRowHash!)}) differ: a Bitcoin block was undone or replaced while the figures were read.`,
      };
    if (indexed === null || custody === null) return { result: "unknown", reasonCode: "tracker_no_outputs", reason: "BNBench's Bitcoin tracker has no output of this Rune indexed." };
    if (custody > indexed) return { result: "unknown", reasonCode: "tracker_inconsistent", reason: "The tracker reports more units in custody than exist on all outputs." };
    return null;
  };
  const gated = (g: Gate) => ({ result: g.result, reason: g.reason, reasonCode: g.reasonCode });

  const checks: Check[] = [];

  // ---------------------------------------------------------------- reserves.lifecycle
  {
    const base = {
      id: "reserves.lifecycle",
      section: SECTION,
      claim: "The Rune shown for this coin is the one the bridge links on chain.",
      method: "onchain" as const,
      scope: "The bridge's own record of the coin: registered, linked, and the Rune id. A Rune that is still being etched is a stage of a new coin, not a fault.",
      assumptions: ["The Rune id can be linked once and never changed (RuneBridge.enableRune)."],
      freshness: fresh(["bsc"]),
      sources: [srcCoins, idx("coins, launches", "the Rune id and launch state the coin's page shows")],
      inputs: { coin, runeId: b.runeId, launchState: b.launchState, commitTxid: b.commitTxid, revealTxid: b.revealTxid, head },
    };
    const g = lifecycleGate() ?? staleGate(["bsc"]);
    if (g) {
      const etch = g.result === "pending" ? ` Launch state in BNBench's index: ${b.launchState ?? "not recorded"}${b.revealTxid ? `; etching transaction ${b.revealTxid}` : b.commitTxid ? `; commit transaction ${b.commitTxid}` : ""}.` : "";
      checks.push(mkCheck({ ...base, ...gated(g), reason: g.reason + etch }));
    } else if (b.runeId === null) {
      checks.push(
        mkCheck({ ...base, result: "unknown", reasonCode: "index_missing_rune", reason: "The bridge links a Rune, but BNBench's index has not recorded it for this coin.", expected: vText(chainRuneId!) }),
      );
    } else {
      const same = b.runeId === chainRuneId;
      checks.push(
        mkCheck({
          ...base,
          expected: vText(chainRuneId!),
          observed: vText(b.runeId),
          ...(same ? {} : { reasonCode: "rune_id_differs", reason: `The bridge links Rune ${chainRuneId}; the coin's page shows ${b.runeId}.` }),
        }),
      );
    }
  }

  // ---------------------------------------------------------------- reserves.units
  {
    const base = {
      id: "reserves.units",
      section: SECTION,
      claim: `One raw Rune unit is exactly 10^(${decimals ?? "?"} - ${div}) raw coin units on the bridge, and every bridge amount is a whole number of Rune units.`,
      method: "onchain" as const,
      scope: "The bridge's unit scale against the coin's own decimals() and the Rune's divisibility, and every bridge counter and open request against that scale. Nothing is rounded: a fraction is a failure.",
      assumptions: [`The Rune's divisibility is ${div}, as BNBench etches every Rune.`],
      freshness: fresh(["bsc"]),
      sources: [srcCoins, call(token, "decimals()"), srcStats],
      inputs: { decimals, div, unitScale: coin?.unitScale ?? null, stats, withdrawals, deposits, totalSupply: state.token.totalSupply },
    };
    const g = (!coin ? lifecycleGate() : !registered ? lifecycleGate() : null) ?? staleGate(["bsc"]);
    if (g) checks.push(mkCheck({ ...base, ...gated(g) }));
    else if (decimals === null || scaleExpected === null)
      checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "decimals_unread", reason: `The coin's decimals() could not be read or are not supported.${failed("token.decimals")}` }));
    else if (scaleOnChain !== scaleExpected) checks.push(mkCheck({ ...base, expected: vInt(scaleExpected, "units"), observed: vInt(scaleOnChain ?? 0n, "units") }));
    else {
      // The scale is right. Now every amount must be a whole number of Rune units, and none may exceed the supply.
      let bad: { code: string; text: string } | null = null;
      const whole = (name: string, v: bigint | null) => {
        if (!bad && v !== null && v % scaleExpected! !== 0n) bad = { code: "fractional_units", text: `${name} is ${v} raw coin units, which is not a whole number of Rune units (remainder ${v % scaleExpected!}).` };
      };
      if (st) for (const [k, v] of Object.entries(st)) whole(`The bridge's "${k}" counter`, v);
      for (const w of withdrawals) whole(`Request #${w.seq} to Bitcoin`, big(w.amount));
      const cap = totalSupply ?? premine * scaleExpected;
      const within = (name: string, tokenUnits: bigint | null) => {
        if (!bad && tokenUnits !== null && tokenUnits > cap) bad = { code: "amount_exceeds_supply", text: `${name} is larger than the coin's whole supply: an amount was converted twice, or the index is wrong.` };
      };
      for (const w of withdrawals) within(`Request #${w.seq} to Bitcoin`, big(w.amount));
      for (const d of deposits) within(`Deposit ${short(`${d.txid}:${d.vout}`)}`, (big(d.units) ?? 0n) * scaleExpected);
      if (custody !== null) within("The custody figure", custody * scaleExpected);
      const found = bad as { code: string; text: string } | null;
      checks.push(
        mkCheck({
          ...base,
          expected: vInt(scaleExpected, "units"),
          observed: vInt(scaleOnChain, "units"),
          ...(found ? { result: "mismatch" as const, reasonCode: found.code, reason: found.text } : {}),
        }),
      );
    }
  }

  // ---------------------------------------------------------------- reserves.issued
  {
    const base = {
      id: "reserves.issued",
      section: SECTION,
      claim: "Every Rune unit that was etched is still on an unspent Bitcoin output.",
      method: "reconciled" as const,
      scope: "The coin's whole supply in Rune units against the units BNBench's tracker finds on all unspent outputs. Fewer means units were burned or moved in a way the tracker does not classify; more means supply nobody etched. Either is reported here and never folded into the backing.",
      assumptions: [ASSUME_TRACKER, "The etching's premine is the coin's whole supply: one Rune unit per 10^(decimals - divisibility) coin units."],
      freshness: fresh(["btc"]),
      sources: [call(token, "totalSupply()"), srcTracker],
      inputs: { premine, indexed: b.indexedUnits, tip: b.tip, tipRowHash: b.tipRowHash ?? null },
    };
    const g = lifecycleGate() ?? btcGate() ?? staleGate(["btc"]);
    if (g) checks.push(mkCheck({ ...base, ...gated(g) }));
    else {
      const diff = indexed! - premine;
      checks.push(
        mkCheck({
          ...base,
          expected: vAmount(runes(premine)),
          observed: vAmount(runes(indexed!)),
          ...(diff < 0n
            ? { reasonCode: "issued_less", reason: `${-diff} raw Rune units fewer than were etched are on unspent outputs: burned, or moved in a way the tracker does not classify.` }
            : diff > 0n
              ? { reasonCode: "issued_more", reason: `${diff} raw Rune units more than were etched are on unspent outputs: supply nobody etched.` }
              : {}),
        }),
      );
    }
  }

  // ---------------------------------------------------------------- reserves.bridge_counters
  {
    const base = {
      id: "reserves.bridge_counters",
      section: SECTION,
      claim: "The bridge's own counters add up: everything ever requested is pending, sent or refunded.",
      method: "onchain" as const,
      scope: "RuneBridge.stats for this coin at one block: locked = pending + sent + refunded.",
      assumptions: [],
      freshness: fresh(["bsc"]),
      sources: [srcStats],
      inputs: { stats, head },
    };
    const g = staleGate(["bsc"]);
    if (!statsOk) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "stats_unread", reason: `The bridge's counters could not be read.${failed("bridge.stats")}` }));
    else if (g) checks.push(mkCheck({ ...base, ...gated(g) }));
    else checks.push(mkCheck({ ...base, expected: vAmount(tokens(st!.pending! + st!.sent! + st!.refunded!)), observed: vAmount(tokens(st!.locked!)) }));
  }

  // ---------------------------------------------------------------- reserves.bridge_balance
  const liabilities = statsOk && st!.sent! >= st!.released! ? st!.sent! - st!.released! + st!.pending! : null;
  const outstanding = statsOk && st!.sent! >= st!.released! ? st!.sent! - st!.released! : null;
  {
    const base = {
      id: "reserves.bridge_balance",
      section: SECTION,
      claim: "The bridge holds at least every coin it owes: coins for Runes at large, plus requests waiting to be sent or refunded.",
      method: "onchain" as const,
      scope: "The coin's balance of the bridge contract against all of the bridge's liabilities for this coin, outstanding (sent - released) and pending, each counted once, at one block.",
      assumptions: ["A balance above what is owed backs nothing: anyone can send coins to the bridge, and that creates no Runes."],
      freshness: fresh(["bsc"]),
      sources: [srcBalance, srcStats],
      inputs: { stats, balance: state.token.balanceOfBridge, head },
    };
    const g = staleGate(["bsc"]);
    if (!statsOk) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "stats_unread", reason: `The bridge's counters could not be read.${failed("bridge.stats")}` }));
    else if (liabilities === null) checks.push(mkCheck({ ...base, result: "mismatch", reasonCode: "released_above_sent", reason: `The bridge has released ${st!.released} raw units but marked only ${st!.sent} as sent.` }));
    else if (balance === null) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "balance_unread", reason: `The coin's balance of the bridge could not be read.${failed("token.balanceOfBridge")}`, expected: vAmount(tokens(liabilities)) }));
    else if (g) checks.push(mkCheck({ ...base, ...gated(g), expected: vAmount(tokens(liabilities)), observed: vAmount(tokens(balance)) }));
    else {
      const ok = balance >= liabilities;
      checks.push(
        mkCheck({
          ...base,
          result: ok ? "pass" : "mismatch",
          expected: vAmount(tokens(liabilities)),
          observed: vAmount(tokens(balance)),
          ...(ok
            ? {}
            : {
                reasonCode: "bridge_shortfall",
                reason: `The bridge holds ${liabilities - balance} raw coin units fewer than it owes (outstanding ${outstanding}, pending ${st!.pending}, balance ${balance}).`,
              }),
        }),
      );
    }
  }

  // ---------------------------------------------------------------- the reconciliation, used by two checks
  interface Recon {
    gate: Gate | null;
    outside: bigint;
    required: bigint;
    /** Units missing from the issued supply, counted as burned; zero when none are missing. */
    burned: bigint;
    usedW: typeof withdrawals;
    usedD: typeof deposits;
    /** What no listed item explains, raw coin units. Positive: more Runes at large than the bridge accounts for. */
    unexplained: bigint;
    explainedBy: string[];
  }
  const recon = ((): Recon | { gate: Gate } => {
    const g = lifecycleGate() ?? (scale === null ? { result: "unknown" as const, reasonCode: "scale_unusable", reason: "The bridge's unit scale is not the expected one, so no amount can be converted (see reserves.units)." } : null);
    if (g) return { gate: g };
    if (!statsOk || outstanding === null) return { gate: { result: "unknown", reasonCode: "stats_unread", reason: `The bridge's counters could not be read or are inconsistent.${failed("bridge.stats")}` } };
    const bg = btcGate();
    if (bg) return { gate: bg };
    if (duplicateConflict) return { gate: { result: "unknown", reasonCode: "index_inconsistent", reason: duplicateConflict } };
    const sg = staleGate(["bsc", "btc", "index"]);
    if (sg) return { gate: sg };

    const sc = scale!;
    const wCand = withdrawals.filter((w) => w.status === "Batched" && w.batchConfirmed);
    const dCand = deposits;
    const wAmt = wCand.map((w) => big(w.amount) ?? 0n);
    const dAmt = dCand.map((d) => (big(d.units) ?? 0n) * sc);
    const sUnits = skipped.reduce((s, x) => s + (big(x.units) ?? 0n), 0n);
    const burned = indexed! < premine ? premine - indexed! : 0n;
    const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
    const r = reconcile({
      scale: sc,
      issuedRuneUnits: indexed!,
      custodyRuneUnits: custody!,
      stats: { locked: st!.locked!, sent: st!.sent!, refunded: st!.refunded!, released: st!.released!, pending: st!.pending! },
      bridgeTokenBalance: balance ?? 0n,
      leftCustodyNotMarked: 0n,
      inCustodyNotReleased: 0n,
    });
    // raw difference plus what never ends (skipped deposits and burned units sit on the bridge's side for good)
    const fixed = r.rawDifference + (sUnits + burned) * sc;
    /** Contribution of each in-flight item if it is counted: a withdrawal lowers the difference, a deposit raises it. */
    const contrib = [...wAmt.map((a) => -a), ...dAmt];
    const n = contrib.length;
    let chosen: boolean[] | null = null;
    const all = fixed + sum(contrib);
    if (all === 0n) chosen = contrib.map(() => true);
    else if (fixed === 0n) chosen = contrib.map(() => false);
    else if (n <= MAX_SUBSET_ITEMS) {
      for (let mask = 1; mask < (1 << n) - 1 && !chosen; mask++) {
        let t = fixed;
        for (let i = 0; i < n; i++) if (mask & (1 << i)) t += contrib[i]!;
        if (t === 0n) chosen = contrib.map((_, i) => Boolean(mask & (1 << i)));
      }
    }
    const usedW = chosen ? wCand.filter((_, i) => chosen![i]) : wCand;
    const usedD = chosen ? dCand.filter((_, i) => chosen![wCand.length + i]) : dCand;
    const explainedBy: string[] = [];
    for (const w of usedW) explainedBy.push(`request #${w.seq} to Bitcoin (${big(w.amount)} raw coin units; batch ${w.batchTxid} is in a Bitcoin block, not yet marked sent on BSC)`);
    for (const d of usedD) explainedBy.push(`deposit ${d.txid}:${d.vout} (${d.units} raw Rune units in custody, ${d.status}, not yet released on BSC)`);
    return { gate: null, outside: r.outsideRuneUnits, required: r.requiredBacking, burned, usedW, usedD, unexplained: chosen ? 0n : all, explainedBy };
  })();

  const fixedNotes = (): string[] => {
    const out: string[] = [];
    if ("burned" in recon && recon.burned > 0n) out.push(`${recon.burned} raw Rune units are missing from the issued supply and are counted as burned (see reserves.issued).`);
    for (const s of skipped) out.push(`${s.units} raw Rune units reached custody in ${s.txid}:${s.vout} without a valid deposit${s.reason ? ` (${s.reason})` : ""}: they stay in custody and nobody is owed coins for them.`);
    return out;
  };

  // ---------------------------------------------------------------- reserves.outside_vs_bridge
  {
    const base = {
      id: "reserves.outside_vs_bridge",
      section: SECTION,
      claim: "Every Rune unit outside custody is matched by coins the bridge has sent to Bitcoin and not taken back.",
      method: "reconciled" as const,
      scope: `Rune units outside custody on Bitcoin, times the unit scale, against the bridge's (sent - released) on BSC. ${TWO_CHAINS} A difference counts as explained only when it equals named requests in flight.`,
      assumptions: [ASSUME_TRACKER, ASSUME_NOW, "An in-flight request may have settled on chain between the two reads; any subset of the listed ones is accepted and the ones used are named. Where more than one combination fits, the first one found is named.", ...fixedNotes()],
      freshness: fresh(["bsc", "btc", "index"]),
      sources: [srcStats, srcTracker, srcRequests],
      inputs: { stats, indexed: b.indexedUnits, custody: b.custodyUnits, withdrawals, deposits, skipped, tip: b.tip, tipRowHash: b.tipRowHash ?? null, head, bscCursor: b.bscCursor },
    };
    if (recon.gate) checks.push(mkCheck({ ...base, ...gated(recon.gate) }));
    else {
      const r = recon as Recon;
      const expected = vAmount(tokens(outstanding!));
      const observed = vAmount(tokens(r.required));
      if (r.unexplained !== 0n) {
        const n = r.unexplained > 0n ? r.unexplained : -r.unexplained;
        const also = r.explainedBy.length ? ` ${r.explainedBy.length} request(s) in flight are already counted and do not explain it.` : "";
        checks.push(
          mkCheck({
            ...base,
            result: "mismatch",
            expected,
            observed,
            reasonCode: r.unexplained > 0n ? "unexplained_deficit" : "unexplained_surplus",
            reason:
              r.unexplained > 0n
                ? `${n} raw coin units (${n / scale!} raw Rune units) of Runes outside custody are matched by nothing the bridge has sent, and no request in flight explains it.${also}`
                : `The bridge accounts for ${n} raw coin units (${n / scale!} raw Rune units) more than there are Runes outside custody, and no listed request or deposit explains it. Not a shortfall: custody holds more than it owes.${also}`,
          }),
        );
      } else if (r.explainedBy.length) {
        checks.push(mkCheck({ ...base, result: "pending", expected, observed, reasonCode: "in_flight", reason: `The two sides differ by exactly these crossings in flight: ${r.explainedBy.join("; ")}.` }));
      } else checks.push(mkCheck({ ...base, result: "pass", expected, observed }));
    }
  }

  // ---------------------------------------------------------------- reserves.coverage_identity
  {
    const base = {
      id: "reserves.coverage_identity",
      section: SECTION,
      claim: "Issued Runes less what the bridge has out equals what custody holds.",
      method: "reconciled" as const,
      scope: "issued * scale - (sent - released) = custody * scale, with the same in-flight items as reserves.outside_vs_bridge. This is that same accounting rearranged, a cross-check of the arithmetic. It is not a second, independent piece of evidence.",
      assumptions: [ASSUME_TRACKER, ASSUME_NOW, ...fixedNotes()],
      freshness: fresh(["bsc", "btc", "index"]),
      sources: [srcStats, srcTracker, srcRequests],
      inputs: { stats, indexed: b.indexedUnits, custody: b.custodyUnits, withdrawals, deposits, skipped, head, tip: b.tip },
    };
    if (recon.gate) checks.push(mkCheck({ ...base, ...gated(recon.gate) }));
    else {
      const r = recon as Recon;
      const sc = scale!;
      const expected = vAmount(tokens(custody! * sc));
      const observed = vAmount(tokens(indexed! * sc - outstanding!));
      if (r.unexplained !== 0n)
        checks.push(mkCheck({ ...base, result: "mismatch", expected, observed, reasonCode: "identity_differs", reason: `The two sides differ by ${r.unexplained > 0n ? r.unexplained : -r.unexplained} raw coin units that no listed item explains (see reserves.outside_vs_bridge).` }));
      else if (r.explainedBy.length) checks.push(mkCheck({ ...base, result: "pending", expected, observed, reasonCode: "in_flight", reason: `The two sides differ by exactly the ${r.explainedBy.length} crossing(s) in flight named in reserves.outside_vs_bridge.` }));
      else checks.push(mkCheck({ ...base, result: "pass", expected, observed }));
    }
  }

  // ---------------------------------------------------------------- reserves.supply_covered
  {
    const base = {
      id: "reserves.supply_covered",
      section: SECTION,
      claim: "Runes in custody plus coins in the bridge cover the coin's whole supply.",
      method: "reconciled" as const,
      scope: `The status the reserves page shows for this coin ("backed"), recomputed with the bridge's balance read on chain: custody * scale + bridge balance >= total supply. It holds during a crossing too, because coins are locked before Runes leave custody and Runes reach custody before coins are released. ${TWO_CHAINS}`,
      assumptions: [ASSUME_TRACKER, ASSUME_NOW],
      freshness: fresh(["bsc", "btc"]),
      sources: [srcBalance, call(token, "totalSupply()"), srcTracker],
      inputs: { custody: b.custodyUnits, balance: state.token.balanceOfBridge, totalSupply: state.token.totalSupply, head, tip: b.tip },
    };
    const g =
      lifecycleGate() ??
      (scale === null ? ({ result: "unknown", reasonCode: "scale_unusable", reason: "The bridge's unit scale is not the expected one, so no amount can be converted (see reserves.units)." } as Gate) : null) ??
      btcGate() ??
      (balance === null || totalSupply === null ? ({ result: "unknown", reasonCode: "balance_unread", reason: "The coin's supply or its balance of the bridge could not be read." } as Gate) : null) ??
      staleGate(["bsc", "btc"]);
    if (g) checks.push(mkCheck({ ...base, ...gated(g) }));
    else {
      const have = custody! * scale! + balance!;
      const ok = have >= totalSupply!;
      checks.push(
        mkCheck({
          ...base,
          result: ok ? "pass" : "mismatch",
          expected: vAmount(tokens(totalSupply!)),
          observed: vAmount(tokens(have)),
          ...(ok ? {} : { reasonCode: "supply_short", reason: `Custody and the bridge together cover ${totalSupply! - have} raw coin units fewer than the supply.` }),
        }),
      );
    }
  }

  // ---------------------------------------------------------------- reserves.page_figure
  {
    const shown = big(c.index.coin.lockedInBridge);
    const base = {
      id: "reserves.page_figure",
      section: SECTION,
      claim: "The locked amount BNBench's pages show for this coin is what the bridge owes on chain.",
      method: "onchain" as const,
      scope: "The figure in BNBench's index (built from the bridge's events) against outstanding + pending read from the bridge at one block. Coins sent to the bridge by a plain transfer are in neither.",
      assumptions: [],
      freshness: fresh(["bsc", "index"]),
      sources: [srcStats, idx("coins", "locked_in_bridge, kept by the BSC indexer from the bridge's events")],
      inputs: { stats, shown: c.index.coin.lockedInBridge, head, bscCursor: b.bscCursor },
    };
    const g = staleGate(["bsc", "index"]);
    if (liabilities === null || shown === null) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "stats_unread", reason: `The bridge's counters or the index's figure could not be read.${failed("bridge.stats")}` }));
    else if (g) checks.push(mkCheck({ ...base, ...gated(g), expected: vAmount(tokens(liabilities)), observed: vAmount(tokens(shown)) }));
    else if (shown !== liabilities && (!b.bscCursor || b.bscCursor.block < head.blockNumber))
      checks.push(
        mkCheck({
          ...base,
          result: "unknown",
          expected: vAmount(tokens(liabilities)),
          observed: vAmount(tokens(shown)),
          reasonCode: "index_behind",
          reason: b.bscCursor
            ? `The figures differ, and BNBench's index is at block ${b.bscCursor.block}, ${head.blockNumber - b.bscCursor.block} blocks behind the block the bridge was read at: a bridge event in between would explain it.`
            : "The figures differ, and BNBench's index has no BSC position recorded.",
        }),
      );
    else checks.push(mkCheck({ ...base, expected: vAmount(tokens(liabilities)), observed: vAmount(tokens(shown)) }));
  }

  // ---------------------------------------------------------------- reserves.custody_outside_look
  {
    const x = b.explorerCheck;
    const base = {
      id: "reserves.custody_outside_look",
      section: SECTION,
      claim: "Public Bitcoin explorers list every custody output BNBench's tracker counts Runes on.",
      method: "reconciled" as const,
      scope: "All custody outputs, not only this coin's: the custody address's unspent outputs on outside explorers against the tracker's list, checked in the background every few minutes. The explorers confirm the outputs exist and are unspent; they do not report Rune balances.",
      assumptions: ["An output a withdrawal batch is spending right now is left out of the comparison.", "An explorer is another operator's service and can be wrong or behind."],
      freshness: { stale: false, ...(btcCp ? { btc: btcCp } : {}) } as Freshness,
      sources: (x?.sources ?? []).map((name): SourceRef => ({ kind: "btc_explorer", name, note: `unspent outputs of the custody address${b.custodyAddress ? ` ${b.custodyAddress}` : ""}` })),
      inputs: { check: x, custodyAddress: b.custodyAddress },
    };
    const age = x ? now - x.checkedAt : 0;
    const look = (v: string): Value => vText(v);
    if (!x) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "no_outside_look", reason: "No outside look at custody has run on this server yet, or it is turned off." }));
    else if (age > STALE_POLICY.explorerSeconds)
      checks.push(
        mkCheck({ ...base, result: "unknown", reasonCode: "stale_inputs", reason: `The last outside look at custody is ${Math.floor(age / 60)} minutes old.`, freshness: { ...base.freshness, stale: true, staleReason: `The last outside look at custody is ${Math.floor(age / 60)} minutes old.` } }),
      );
    else if (x.status === "match") checks.push(mkCheck({ ...base, result: "pass", expected: look("every output listed"), observed: look(`${x.outputs} outputs listed by ${x.sources.join(", ") || "the explorers"}`) }));
    else if (x.status === "mismatch")
      checks.push(mkCheck({ ...base, result: "mismatch", expected: look("every output listed"), observed: look("an output is missing"), reasonCode: "custody_output_missing", reason: "An outside explorer did not list a custody output the tracker counts, on two looks in a row." }));
    else checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "explorers_unavailable", reason: "No outside explorer answered the last look." }));
  }

  // ---------------------------------------------------------------- reserves.paused
  {
    const p = state.bridge.paused;
    const base = {
      id: "reserves.paused",
      section: SECTION,
      claim: "The bridge is open for crossings.",
      method: "onchain" as const,
      scope: "RuneBridge.paused() at one block. While paused, nobody can start a crossing to Bitcoin and no deposit is released on BSC; marking sent and refunding still work. The guardian or the owner can pause; only the owner can reopen.",
      assumptions: [],
      freshness: fresh(["bsc"]),
      sources: [call(set.bridge, "paused()")],
      inputs: { paused: p, head },
    };
    const g = staleGate(["bsc"]);
    if (p === null) checks.push(mkCheck({ ...base, result: "unknown", reasonCode: "paused_unread", reason: `Whether the bridge is paused could not be read.${failed("bridge.paused")}` }));
    else if (g) checks.push(mkCheck({ ...base, ...gated(g), expected: vBool(false), observed: vBool(p) }));
    else if (p) checks.push(mkCheck({ ...base, result: "pending", expected: vBool(false), observed: vBool(true), reasonCode: "bridge_paused", reason: "The bridge is paused: no new crossing to Bitcoin and no release on BSC until its owner reopens it." }));
    else checks.push(mkCheck({ ...base, result: "pass", expected: vBool(false), observed: vBool(false) }));
  }

  // ---------------------------------------------------------------- figures
  const haveBtc = indexed !== null && custody !== null && custody <= indexed && !btcInconsistent;
  const reserves: ReserveFigures = {
    runeId: chainRuneId ?? b.runeId,
    runeName: b.runeName,
    tokenDecimals: decimals ?? 18,
    runeDivisibility: div,
    scale: (scale ?? scaleExpected ?? 0n).toString(),
    issuedRuneUnits: haveBtc ? indexed!.toString() : null,
    custodyRuneUnits: haveBtc ? custody!.toString() : null,
    outsideRuneUnits: haveBtc ? (indexed! - custody!).toString() : null,
    outstandingTokenUnits: outstanding !== null ? outstanding.toString() : null,
    pendingTokenUnits: statsOk ? st!.pending!.toString() : null,
    bridgeTokenBalance: balance !== null ? balance.toString() : null,
    bridgeExcess: balance !== null && liabilities !== null ? (balance - liabilities).toString() : null,
    bridgePaused: state.bridge.paused,
    inFlight,
  };
  return { reserves, checks };
}
