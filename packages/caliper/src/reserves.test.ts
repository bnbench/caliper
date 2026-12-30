/**
 * Every capture in this file is SYNTHETIC: made up by `synthetic()` below to exercise one rule at a time.
 * None of it is a recorded coin, block or transaction.
 */
import { describe, expect, it } from "vitest";
import type { CoinCapture, IndexBitcoin, StateCapture } from "./capture.js";
import { buildReserveSection, STALE_POLICY } from "./reserves.js";
import type { Check } from "./types.js";

const NOW = 1_800_000_000;
const SCALE = 10n ** 12n;
const PREMINE = 10n ** 15n;
const SUPPLY = PREMINE * SCALE;
const TOKEN = `0x${"11".repeat(20)}`;
const BRIDGE = `0x${"b0".repeat(20)}`;
const TXID = (n: number) => n.toString(16).padStart(64, "0");

interface Over {
  /** Bridge counters, raw coin units. */
  sent?: bigint;
  released?: bigint;
  pending?: bigint;
  refunded?: bigint;
  locked?: bigint;
  /** Coin balance of the bridge; default: exactly what it owes. */
  balance?: bigint | null;
  /** Rune units on custody; default: premine less what is outstanding. */
  custody?: bigint;
  indexed?: bigint | null;
  paused?: boolean | null;
  registered?: boolean;
  enabled?: boolean;
  unitScale?: bigint;
  decimals?: number | null;
  withdrawals?: IndexBitcoin["withdrawals"];
  deposits?: IndexBitcoin["deposits"];
  skipped?: IndexBitcoin["skippedDeposits"];
  btcSeenAgo?: number;
  headAgo?: number;
  cursorBehind?: number;
  tipRowHash?: string | null;
  explorer?: IndexBitcoin["explorerCheck"];
  launchState?: string;
  indexRuneId?: string | null;
  lockedInBridge?: bigint;
}

function synthetic(o: Over = {}): CoinCapture {
  const sent = o.sent ?? 0n;
  const released = o.released ?? 0n;
  const pending = o.pending ?? 0n;
  const refunded = o.refunded ?? 0n;
  const locked = o.locked ?? pending + sent + refunded;
  const owed = sent - released + pending;
  const enabled = o.enabled ?? true;
  const registered = o.registered ?? true;
  const head = { chainId: 56, blockNumber: 142_000_000, blockHash: `0x${"aa".repeat(32)}`, timestamp: NOW - (o.headAgo ?? 3) };
  const tipHash = "00".repeat(28) + "abcdef01";
  const state = {
    head,
    token: {
      name: "Synthetic",
      symbol: "SYN",
      decimals: o.decimals === undefined ? 18 : o.decimals,
      totalSupply: SUPPLY.toString(),
      launchpad: null,
      balanceOfBridge: o.balance === null ? null : (o.balance ?? owed).toString(),
      balanceOfLaunchpad: "0",
      balanceOfPoolManager: "0",
    },
    bridge: {
      coin: { registered, enabled, runeBlock: enabled ? 900_000 : 0, runeTx: enabled ? 7 : 0, unitScale: (registered ? (o.unitScale ?? SCALE) : 0n).toString(), nextSeq: 0 },
      stats: { locked: locked.toString(), sent: sent.toString(), refunded: refunded.toString(), released: released.toString(), pending: pending.toString() },
      limits: { minWithdrawal: "0", dailyReleaseCap: "0" },
      owner: null,
      pendingOwner: null,
      attester: null,
      guardian: null,
      paused: o.paused === undefined ? false : o.paused,
      withdrawalFee: "0",
      feeReceiver: null,
    },
    failed: {},
  } as unknown as StateCapture;
  const bitcoin: IndexBitcoin = {
    network: "mainnet",
    custodyAddress: "bc1psyntheticcustody",
    runeId: o.indexRuneId === undefined ? (enabled ? "900000:7" : null) : o.indexRuneId,
    runeName: "SYNTHETIC•COIN",
    launchState: o.launchState ?? "ETCHED",
    commitTxid: TXID(1),
    revealTxid: TXID(2),
    runeDivisibility: 6,
    indexedUnits: o.indexed === null ? null : (o.indexed ?? PREMINE).toString(),
    custodyUnits: o.indexed === null ? null : (o.custody ?? PREMINE - (sent - released) / SCALE).toString(),
    tip: { height: 930_000, blockHash: tipHash, seenAt: NOW - (o.btcSeenAgo ?? 120) },
    depositConfirmations: 6,
    withdrawals: o.withdrawals ?? [],
    deposits: o.deposits ?? [],
    explorerCheck: o.explorer === undefined ? { status: "match", checkedAt: NOW - 60, sources: ["mempool.space", "blockstream.info"], outputs: 4 } : o.explorer,
    bscCursor: { block: head.blockNumber - (o.cursorBehind ?? 2), seenAt: NOW - 2 },
    tipRowHash: o.tipRowHash === undefined ? tipHash : o.tipRowHash,
    ...(o.skipped ? { skippedDeposits: o.skipped } : {}),
  };
  return {
    schema: "caliper-capture/1",
    network: { chainId: 56, name: "BNB Smart Chain", testnet: false },
    token: TOKEN,
    set: { contractSet: 1, launchpad: "0x01", hook: "0x02", feeVault: "0x03", router: "0x04", bridge: BRIDGE, poolManager: "0x05", btcb: "0x06", startBlock: 1 },
    launch: null,
    code: [],
    state,
    index: { coin: { token: TOKEN, symbol: "SYN", lockedInBridge: (o.lockedInBridge ?? owed).toString() } as CoinCapture["index"]["coin"], bitcoin },
    references: { schema: "caliper-references/1", builds: [], roles: {} },
    evidence: null,
    capturedAt: NOW,
  };
}

const run = (o: Over = {}) => {
  const s = buildReserveSection(synthetic(o));
  const by = Object.fromEntries(s.checks.map((c) => [c.id, c])) as Record<string, Check>;
  return { ...s, by };
};
const results = (by: Record<string, Check>) => Object.fromEntries(Object.entries(by).map(([k, c]) => [k, c.result]));

const ALL_IDS = [
  "reserves.lifecycle",
  "reserves.units",
  "reserves.issued",
  "reserves.bridge_counters",
  "reserves.bridge_balance",
  "reserves.outside_vs_bridge",
  "reserves.coverage_identity",
  "reserves.supply_covered",
  "reserves.page_figure",
  "reserves.custody_outside_look",
  "reserves.paused",
];

describe("reserves (synthetic captures)", () => {
  it("zero crossings: everything passes, nothing outside custody", () => {
    const { by, reserves, checks } = run();
    expect(checks.map((c) => c.id)).toEqual(ALL_IDS);
    expect(Object.values(results(by)).every((r) => r === "pass")).toBe(true);
    expect(reserves).toMatchObject({ outsideRuneUnits: "0", outstandingTokenUnits: "0", pendingTokenUnits: "0", bridgeExcess: "0", scale: SCALE.toString(), inFlight: [] });
    // every check carries its own checkpoints, the two chains apart
    expect(by["reserves.outside_vs_bridge"]!.freshness.bsc?.blockNumber).toBe(142_000_000);
    expect(by["reserves.outside_vs_bridge"]!.freshness.btc?.height).toBe(930_000);
    expect(by["reserves.bridge_balance"]!.freshness.btc).toBeUndefined();
    expect(by["reserves.issued"]!.freshness.bsc).toBeUndefined();
  });

  it("1 raw Rune unit outstanding is 10^12 raw coin units, exactly", () => {
    const { by, reserves } = run({ sent: SCALE });
    expect(by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(by["reserves.outside_vs_bridge"]!.expected).toMatchObject({ kind: "amount", amount: { raw: "1000000000000" } });
    expect(reserves.outsideRuneUnits).toBe("1");
    expect(reserves.outstandingTokenUnits).toBe("1000000000000");
  });

  it("nonzero settled balances reconcile", () => {
    const { by, reserves } = run({ sent: 5_000_000n * SCALE, released: 1_250_000n * SCALE, refunded: 40n * SCALE });
    expect(Object.values(results(by)).every((r) => r === "pass")).toBe(true);
    expect(reserves.outsideRuneUnits).toBe("3750000");
    expect(by["reserves.coverage_identity"]!.scope).toMatch(/not a second, independent piece of evidence/);
    expect(by["reserves.bridge_counters"]!.difference).toBe("0");
  });

  it("a one-unit shortage in the bridge is a mismatch with the exact number", () => {
    const owed = 1_000n * SCALE;
    const { by, reserves } = run({ sent: owed, balance: owed - 1n });
    const c = by["reserves.bridge_balance"]!;
    expect(c.result).toBe("mismatch");
    expect(c.difference).toBe("-1");
    expect(c.reasonCode).toBe("bridge_shortfall");
    expect(c.reason).toMatch(/holds 1 raw coin units fewer/);
    expect(reserves.bridgeExcess).toBe("-1");
    expect(by["reserves.supply_covered"]!.result).toBe("mismatch");
  });

  it("one Rune unit outside custody that nothing accounts for is a mismatch", () => {
    const { by } = run({ sent: 1_000n * SCALE, custody: PREMINE - 1_001n });
    const c = by["reserves.outside_vs_bridge"]!;
    expect(c.result).toBe("mismatch");
    expect(c.reasonCode).toBe("unexplained_deficit");
    expect(c.difference).toBe(SCALE.toString());
    expect(by["reserves.coverage_identity"]!.result).toBe("mismatch");
  });

  it("excess coins in the bridge are shown and are not a failure", () => {
    const { by, reserves } = run({ sent: 10n * SCALE, balance: 10n * SCALE + 777n });
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(by["reserves.bridge_balance"]!.difference).toBe("777");
    expect(reserves.bridgeExcess).toBe("777");
    // the excess creates no Runes: the Bitcoin side is unchanged
    expect(by["reserves.outside_vs_bridge"]!.result).toBe("pass");
  });

  it("a paused bridge is stated, and the accounting is still checked", () => {
    const { by, reserves } = run({ sent: 10n * SCALE, paused: true });
    expect(by["reserves.paused"]).toMatchObject({ result: "pending", reasonCode: "bridge_paused" });
    expect(reserves.bridgePaused).toBe(true);
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
  });

  it("a new Rune awaiting confirmations is a stage, not a failure", () => {
    const { by, reserves } = run({ enabled: false, launchState: "REVEALED", indexed: null });
    expect(by["reserves.lifecycle"]).toMatchObject({ result: "pending", reasonCode: "rune_not_linked" });
    expect(by["reserves.lifecycle"]!.reason).toMatch(/REVEALED/);
    for (const id of ["reserves.issued", "reserves.outside_vs_bridge", "reserves.coverage_identity", "reserves.supply_covered"]) expect(by[id]!.result).toBe("pending");
    expect(Object.values(results(by))).not.toContain("mismatch");
    expect(reserves.runeId).toBe(null);
    // not even registered with the bridge yet
    const early = run({ registered: false, enabled: false, launchState: "CREATED", indexed: null });
    expect(early.by["reserves.lifecycle"]).toMatchObject({ result: "pending", reasonCode: "bridge_not_registered" });
    expect(early.by["reserves.units"]!.result).toBe("pending");
  });

  it("stale Bitcoin data: no check that needs it passes or fails", () => {
    const { by } = run({ sent: 10n * SCALE, btcSeenAgo: STALE_POLICY.btcTrackerSeconds + 60 });
    for (const id of ["reserves.issued", "reserves.outside_vs_bridge", "reserves.coverage_identity", "reserves.supply_covered"]) {
      expect(by[id]).toMatchObject({ result: "unknown", reasonCode: "stale_inputs" });
      expect(by[id]!.freshness.stale).toBe(true);
      expect(by[id]!.freshness.staleReason).toMatch(/Bitcoin tracker last advanced 91 minutes ago/);
    }
    // the BSC-only checks are unaffected
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(by["reserves.bridge_balance"]!.freshness.stale).toBe(false);
  });

  it("a stale shortfall is not hidden as a pass, and a stale BSC head stops the BSC checks", () => {
    const owed = 10n * SCALE;
    const { by } = run({ sent: owed, balance: owed - 1n, headAgo: STALE_POLICY.bscHeadSeconds + 1 });
    expect(by["reserves.bridge_balance"]).toMatchObject({ result: "unknown", reasonCode: "stale_inputs", difference: "-1" });
    const behind = run({ sent: owed, cursorBehind: STALE_POLICY.bscCursorBlocks + 1 });
    expect(behind.by["reserves.outside_vs_bridge"]).toMatchObject({ result: "unknown", reasonCode: "stale_inputs" });
    expect(behind.by["reserves.bridge_balance"]!.result).toBe("pass");
  });

  it("a confirmed in-flight transfer is pending and named", () => {
    // 3 units requested; the batch is in a Bitcoin block (Runes left custody) but BSC still says pending
    const w = { seq: 12, amount: (3n * SCALE).toString(), status: "Batched", requestedTx: `0x${TXID(77)}`, batchTxid: TXID(9), batchConfirmed: true, batchStatus: "confirmed" };
    const { by, reserves } = run({ pending: 3n * SCALE, custody: PREMINE - 3n, withdrawals: [w] });
    const c = by["reserves.outside_vs_bridge"]!;
    expect(c).toMatchObject({ result: "pending", reasonCode: "in_flight" });
    expect(c.reason).toContain("request #12 to Bitcoin");
    expect(c.reason).toContain(TXID(9));
    expect(by["reserves.coverage_identity"]!.result).toBe("pending");
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(reserves.inFlight).toEqual([
      { direction: "to_bitcoin", id: "12", status: "Batched, confirmed on Bitcoin, not yet marked sent", tokenUnits: (3n * SCALE).toString(), runeUnits: "3", btcTxid: TXID(9), bscTx: `0x${TXID(77)}` },
    ]);
    // the same request once the attester's markSent has landed but the row still says Batched: nothing left to explain
    const settled = run({ sent: 3n * SCALE, custody: PREMINE - 3n, withdrawals: [w] });
    expect(settled.by["reserves.outside_vs_bridge"]!.result).toBe("pass");
  });

  it("a deposit in custody, not yet released, is pending and named", () => {
    const d = { txid: TXID(5), vout: 0, units: "40", status: "Seen", blockHeight: 929_999 };
    const { by, reserves } = run({ sent: 100n * SCALE, custody: PREMINE - 60n, deposits: [d] });
    expect(by["reserves.outside_vs_bridge"]).toMatchObject({ result: "pending", reasonCode: "in_flight" });
    expect(by["reserves.outside_vs_bridge"]!.reason).toContain(`deposit ${TXID(5)}:0`);
    expect(reserves.inFlight[0]).toMatchObject({ direction: "to_bsc", id: `${TXID(5)}:0`, runeUnits: "40", tokenUnits: (40n * SCALE).toString(), status: "Seen, waiting for 6 confirmations" });
  });

  it("a fresh unexplained shortfall beside a pending item is still a mismatch", () => {
    const w = { seq: 3, amount: (3n * SCALE).toString(), status: "Batched", requestedTx: `0x${TXID(70)}`, batchTxid: TXID(8), batchConfirmed: true };
    // 3 units explained by the batch, 2 more outside custody explained by nothing
    const { by } = run({ pending: 3n * SCALE, custody: PREMINE - 5n, withdrawals: [w] });
    const c = by["reserves.outside_vs_bridge"]!;
    expect(c).toMatchObject({ result: "mismatch", reasonCode: "unexplained_deficit" });
    expect(c.reason).toContain(`${2n * SCALE} raw coin units (2 raw Rune units)`);
    expect(c.reason).toMatch(/1 request\(s\) in flight are already counted and do not explain it/);
  });

  it("a repeated indexer event is counted once", () => {
    const w = { seq: 12, amount: (3n * SCALE).toString(), status: "Batched", requestedTx: `0x${TXID(77)}`, batchTxid: TXID(9), batchConfirmed: true };
    const d = { txid: TXID(5), vout: 0, units: "40", status: "Confirmed", blockHeight: 929_000 };
    const { by, reserves } = run({ sent: 100n * SCALE, pending: 3n * SCALE, custody: PREMINE - 100n - 3n + 40n, withdrawals: [w, { ...w }], deposits: [d, { ...d }] });
    expect(by["reserves.outside_vs_bridge"]!.result).toBe("pending");
    expect(reserves.inFlight).toHaveLength(2);
    // the same request listed twice with different contents: the index is not consistent, nothing is concluded
    const odd = run({ pending: 3n * SCALE, custody: PREMINE - 3n, withdrawals: [w, { ...w, amount: (4n * SCALE).toString() }] });
    expect(odd.by["reserves.outside_vs_bridge"]).toMatchObject({ result: "unknown", reasonCode: "index_inconsistent" });
  });

  it("a reorg while the figures were read: the Bitcoin side is unknown", () => {
    const { by } = run({ sent: 10n * SCALE, custody: PREMINE - 11n, tipRowHash: "ff".repeat(32) });
    for (const id of ["reserves.issued", "reserves.outside_vs_bridge", "reserves.coverage_identity", "reserves.supply_covered"])
      expect(by[id]).toMatchObject({ result: "unknown", reasonCode: "btc_index_inconsistent" });
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
  });

  it("batched payouts: several requests in one confirmed batch, each named", () => {
    const batch = TXID(20);
    const ws = [1, 2, 3].map((seq) => ({ seq, amount: ([10n, 20n, 40n][seq - 1]! * SCALE).toString(), status: "Batched", requestedTx: `0x${TXID(100 + seq)}`, batchTxid: batch, batchConfirmed: true }));
    const { by, reserves } = run({ pending: 70n * SCALE, custody: PREMINE - 70n, withdrawals: ws });
    const c = by["reserves.outside_vs_bridge"]!;
    expect(c.result).toBe("pending");
    for (const seq of [1, 2, 3]) expect(c.reason).toContain(`request #${seq} to Bitcoin`);
    expect(reserves.pendingTokenUnits).toBe((70n * SCALE).toString());
    // two of the three already marked sent on chain, the rows a moment behind
    const partly = run({ pending: 40n * SCALE, sent: 30n * SCALE, custody: PREMINE - 70n, withdrawals: ws });
    expect(partly.by["reserves.outside_vs_bridge"]!.result).toBe("pending");
    expect(partly.by["reserves.outside_vs_bridge"]!.reason).toContain("request #3 to Bitcoin");
    expect(partly.by["reserves.outside_vs_bridge"]!.reason).not.toContain("request #1 to Bitcoin");
  });

  it("a signed but unconfirmed withdrawal changes nothing on Bitcoin yet", () => {
    const w = { seq: 4, amount: (7n * SCALE).toString(), status: "Batched", requestedTx: `0x${TXID(71)}`, batchTxid: TXID(30), batchConfirmed: false, batchStatus: "broadcast" };
    const { by, reserves } = run({ pending: 7n * SCALE, withdrawals: [w] });
    expect(by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(reserves.inFlight[0]!.status).toBe("Batched, broadcast, not yet in a block");
    expect(reserves.outsideRuneUnits).toBe("0");
  });

  it("a refund: coins went back, no Rune moved", () => {
    const { by, reserves } = run({ refunded: 9n * SCALE, sent: 2n * SCALE });
    expect(by["reserves.bridge_counters"]!.result).toBe("pass");
    expect(by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(reserves.bridgeTokenBalance).toBe((2n * SCALE).toString());
    // a refund asked for and not yet made is still pending escrow the bridge must hold
    const asked = run({ pending: 9n * SCALE, withdrawals: [{ seq: 1, amount: (9n * SCALE).toString(), status: "RefundRequested", requestedTx: `0x${TXID(72)}`, batchTxid: null, batchConfirmed: false }] });
    expect(asked.by["reserves.bridge_balance"]!.result).toBe("pass");
    expect(asked.by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(asked.reserves.inFlight[0]!.status).toBe("RefundRequested");
  });

  it("counters that do not add up are a mismatch", () => {
    const { by } = run({ sent: 10n * SCALE, locked: 11n * SCALE });
    expect(by["reserves.bridge_counters"]).toMatchObject({ result: "mismatch", difference: SCALE.toString() });
  });

  it("units: a wrong scale, a fraction and a doubly converted amount are each refused", () => {
    expect(run({ unitScale: 10n ** 6n }).by["reserves.units"]).toMatchObject({ result: "mismatch", difference: (10n ** 6n - SCALE).toString() });
    // with a wrong scale nothing is converted at all
    expect(run({ unitScale: 10n ** 6n }).by["reserves.outside_vs_bridge"]).toMatchObject({ result: "unknown", reasonCode: "scale_unusable" });
    const frac = run({ sent: SCALE + 1n });
    expect(frac.by["reserves.units"]).toMatchObject({ result: "mismatch", reasonCode: "fractional_units" });
    expect(frac.by["reserves.units"]!.reason).toMatch(/remainder 1/);
    const twice = run({ deposits: [{ txid: TXID(6), vout: 0, units: (2n * PREMINE).toString(), status: "Seen", blockHeight: 1 }] });
    expect(twice.by["reserves.units"]).toMatchObject({ result: "mismatch", reasonCode: "amount_exceeds_supply" });
    expect(run({ decimals: null }).by["reserves.units"]).toMatchObject({ result: "unknown", reasonCode: "decimals_unread" });
  });

  it("burned units and unexpected supply are their own discrepancies", () => {
    // 5 units burned by their holder after crossing: fewer exist, the bridge still holds their coins
    const burned = run({ sent: 100n * SCALE, indexed: PREMINE - 5n, custody: PREMINE - 100n });
    expect(burned.by["reserves.issued"]).toMatchObject({ result: "mismatch", reasonCode: "issued_less", difference: "-5" });
    expect(burned.by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(burned.by["reserves.outside_vs_bridge"]!.assumptions.join(" ")).toMatch(/5 raw Rune units are missing from the issued supply/);
    const extra = run({ sent: 100n * SCALE, indexed: PREMINE + 5n, custody: PREMINE - 100n });
    expect(extra.by["reserves.issued"]).toMatchObject({ result: "mismatch", reasonCode: "issued_more", difference: "5" });
    expect(extra.by["reserves.outside_vs_bridge"]).toMatchObject({ result: "mismatch", reasonCode: "unexplained_deficit" });
  });

  it("Runes sent to custody without a deposit are named, not a shortfall", () => {
    const s = [{ txid: TXID(40), vout: 0, units: "25", reason: "no memo" }];
    const named = run({ sent: 100n * SCALE, custody: PREMINE - 100n + 25n, skipped: s });
    expect(named.by["reserves.outside_vs_bridge"]!.result).toBe("pass");
    expect(named.by["reserves.outside_vs_bridge"]!.assumptions.join(" ")).toContain(`${TXID(40)}:0`);
    const unnamed = run({ sent: 100n * SCALE, custody: PREMINE - 100n + 25n });
    expect(unnamed.by["reserves.outside_vs_bridge"]).toMatchObject({ result: "mismatch", reasonCode: "unexplained_surplus" });
    expect(unnamed.by["reserves.outside_vs_bridge"]!.reason).toMatch(/Not a shortfall/);
  });

  it("the Rune on the page must be the one the bridge links", () => {
    expect(run({ indexRuneId: "900000:8" }).by["reserves.lifecycle"]).toMatchObject({ result: "mismatch", reasonCode: "rune_id_differs" });
    expect(run({ indexRuneId: null }).by["reserves.lifecycle"]).toMatchObject({ result: "unknown", reasonCode: "index_missing_rune" });
  });

  it("the page's locked figure is compared with the chain, and an index a few blocks behind is not blamed", () => {
    expect(run({ sent: 10n * SCALE, lockedInBridge: 9n * SCALE, cursorBehind: 0 }).by["reserves.page_figure"]).toMatchObject({ result: "mismatch", difference: (-SCALE).toString() });
    expect(run({ sent: 10n * SCALE, lockedInBridge: 9n * SCALE, cursorBehind: 3 }).by["reserves.page_figure"]).toMatchObject({ result: "unknown", reasonCode: "index_behind" });
  });

  it("the outside look at custody is its own check with its own time", () => {
    expect(run({ explorer: null }).by["reserves.custody_outside_look"]).toMatchObject({ result: "unknown", reasonCode: "no_outside_look" });
    expect(run({ explorer: { status: "mismatch", checkedAt: NOW - 30, sources: ["mempool.space"], outputs: 4 } }).by["reserves.custody_outside_look"]).toMatchObject({ result: "mismatch", reasonCode: "custody_output_missing" });
    expect(run({ explorer: { status: "unavailable", checkedAt: NOW - 30, sources: [], outputs: 4 } }).by["reserves.custody_outside_look"]!.result).toBe("unknown");
    expect(run({ explorer: { status: "match", checkedAt: NOW - STALE_POLICY.explorerSeconds - 1, sources: ["mempool.space"], outputs: 4 } }).by["reserves.custody_outside_look"]).toMatchObject({ result: "unknown", reasonCode: "stale_inputs" });
    const ok = run().by["reserves.custody_outside_look"]!;
    expect(ok.sources).toEqual([expect.objectContaining({ kind: "btc_explorer", name: "mempool.space" }), expect.objectContaining({ kind: "btc_explorer", name: "blockstream.info" })]);
  });

  it("an unread input is never a pass", () => {
    const c = synthetic({ sent: 10n * SCALE });
    c.state.bridge.stats = null;
    c.state.failed["bridge.stats"] = "execution reverted";
    const by = Object.fromEntries(buildReserveSection(c).checks.map((x) => [x.id, x])) as Record<string, Check>;
    for (const id of ["reserves.bridge_counters", "reserves.bridge_balance", "reserves.outside_vs_bridge", "reserves.page_figure"]) expect(by[id]!.result).toBe("unknown");
    expect(by["reserves.bridge_counters"]!.reason).toContain("execution reverted");
    expect(run({ balance: null }).by["reserves.bridge_balance"]).toMatchObject({ result: "unknown", reasonCode: "balance_unread" });
    expect(run({ paused: null }).by["reserves.paused"]!.result).toBe("unknown");
  });

  it("says in plain words what reconciliation does not cover, and names every source", () => {
    const { checks, by } = run({ sent: 10n * SCALE });
    expect(by["reserves.outside_vs_bridge"]!.assumptions.join(" ")).toMatch(/nothing about what custody or the attester will do next/);
    for (const c of checks) {
      expect(c.sources.length).toBeGreaterThan(0);
      expect(c.inputsHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.scope.length).toBeGreaterThan(20);
    }
    expect(by["reserves.issued"]!.sources.some((s) => s.kind === "bnbench_index")).toBe(true);
    expect(by["reserves.bridge_balance"]!.sources.every((s) => s.kind === "bsc_call")).toBe(true);
  });

  it("is a pure function of the capture", () => {
    const a = buildReserveSection(synthetic({ sent: 10n * SCALE }));
    const b = buildReserveSection(synthetic({ sent: 10n * SCALE }));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
