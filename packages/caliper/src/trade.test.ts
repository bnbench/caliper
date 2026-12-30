/**
 * Trade receipts. The fixtures are recorded public mainnet transactions (fixtures/README.md lists their
 * blocks and hashes); every case named "synthetic" edits one of them in memory and says what it changes.
 */
import { readFileSync } from "node:fs";
import { encodeAbiParameters, pad } from "viem";
import { describe, expect, it } from "vitest";
import type { RawLog, TradeCapture } from "./capture.js";
import { TradeError, buildTradeReceipt, listTrades } from "./trade.js";

const load = (name: string): TradeCapture => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const row = (r: ReturnType<typeof buildTradeReceipt>, d: string) => r.rows.find((x) => x.destination === d)!;
const check = (r: ReturnType<typeof buildTradeReceipt>, id: string) => r.checks.find((x) => x.id === id)!;

/** The fee vault's Accrued log of the only trade in a capture. */
const accruedOf = (c: TradeCapture): RawLog => {
  const set = c.sets.find((s) => c.receipt.logs.some((l) => l.address === s.hook))!;
  // Accrued is the vault's only event here that carries amounts in its data
  return c.receipt.logs.find((l) => l.address === set.feeVault && l.data.length >= 2 + 64 * 2)!;
};
const words = (data: string) => (data.slice(2).match(/.{64}/g) ?? []).map((w) => BigInt("0x" + w));
const enc = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({ type: "uint256" as const })), v);

const REAL = [
  "trade-set1-buy",
  "trade-set1-sell",
  "trade-set1-buy-surcharge-buyback",
  "trade-set1-sell-buyback",
  "trade-set2-buy",
  "trade-set2-sell-buyback",
  "trade-set2-sell-sitter",
];

describe("recorded mainnet trades", () => {
  for (const name of REAL) {
    it(`${name}: every destination agrees to the unit`, () => {
      const r = buildTradeReceipt(load(name));
      expect(r.rows.map((x) => `${x.destination}:${x.result}`)).toEqual(["creator:pass", "buyback:pass", "protocol:pass", "referrer:pass", "total:pass"]);
      expect(r.summary.mismatch).toBe(0);
      expect(r.summary.unknown).toBe(0);
      expect(r.firstDifference).toBeNull();
      expect(r.unknowns).toEqual([]);
    });
  }

  it("reads the path from the order of the logs", () => {
    expect(buildTradeReceipt(load("trade-set1-buy")).path).toBe("exactInBuy");
    expect(buildTradeReceipt(load("trade-set1-sell")).path).toBe("exactInSell");
  });

  it("applies the surcharge of the trade's own second: 2,058 bps at 53 s of a 2,500 bps, 300 s window", () => {
    const r = buildTradeReceipt(load("trade-set1-buy-surcharge-buyback"));
    expect(r.rates).toMatchObject({ sniperBps: 2058, totalBps: 2183, elapsedSeconds: 53 });
    expect(r.buyback?.residual?.raw).toBe("0");
  });

  it("no surcharge on the launchpad's own buy inside the launch transaction", () => {
    const r = buildTradeReceipt(load("trade-set2-buy"));
    expect(r.exemptFromSurcharge).toBe(true);
    expect(r.rates).toMatchObject({ sniperBps: 0, elapsedSeconds: 0 });
  });

  it("a real seat-time discount: 12 bps off a 150 bps creator rate, read at the block before", () => {
    const r = buildTradeReceipt(load("trade-set2-sell-sitter"));
    expect(r.rates).toMatchObject({ creatorBps: 138, waiverBps: 12, totalBps: 163 });
    expect(check(r, "trade.sitter_discount").result).toBe("pass");
  });

  it("two trades in one transaction need a log index, and each gets its own receipt", () => {
    const c = load("trade-two-in-one-tx");
    const list = listTrades(c);
    expect(list).toHaveLength(2);
    expect(() => buildTradeReceipt(c)).toThrowError(TradeError);
    for (const t of list) {
      const r = buildTradeReceipt(c, t.logIndex);
      expect(r.logIndex).toBe(t.logIndex);
      expect(r.siblings).toHaveLength(1);
      expect(r.summary.mismatch + r.summary.unknown).toBe(0);
      expect(r.outside.map((o) => o.label)).toContain("Another contract in front");
    }
    expect(() => buildTradeReceipt(c, 1)).toThrowError(/log index/);
  });

  it("is deterministic: the same capture gives the same digest", () => {
    const c = load("trade-set1-sell");
    expect(buildTradeReceipt(c).digest).toBe(buildTradeReceipt(clone(c)).digest);
  });
});

describe("synthetic: one unit moved between destinations", () => {
  it("creator one unit short: the total still agrees, two rows fail", () => {
    const c = load("trade-set2-buy");
    const a = accruedOf(c);
    const [creator, protocol, referral] = words(a.data);
    a.data = enc(creator! - 1n, protocol!, referral!);
    const r = buildTradeReceipt(c);
    expect(row(r, "total").result).toBe("pass");
    expect(row(r, "creator")).toMatchObject({ result: "mismatch", difference: "-1" });
    expect(row(r, "buyback")).toMatchObject({ result: "mismatch", difference: "1" });
    expect(row(r, "protocol").result).toBe("pass");
    expect(r.firstDifference).toBe("The creator received 1 unit too little. The buyback budget received 1 extra unit.");
    expect(r.summary.mismatch).toBeGreaterThanOrEqual(2);
    expect(r.checks[0]!.result).toBe("mismatch"); // mismatches come first
  });

  it("the reverse: protocol one unit short on a first-set trade", () => {
    const c = load("trade-set1-sell");
    const a = accruedOf(c);
    const [creator, protocol] = words(a.data);
    a.data = enc(creator! + 1n, protocol! - 1n);
    const r = buildTradeReceipt(c);
    expect(row(r, "total").result).toBe("pass");
    expect(row(r, "creator")).toMatchObject({ result: "mismatch", difference: "1" });
    expect(row(r, "protocol")).toMatchObject({ result: "mismatch", difference: "-1" });
    expect(r.firstDifference).toBe("The creator received 1 extra unit. BNBench received 1 unit too little.");
    expect(check(r, "trade.hook_event").result).toBe("mismatch"); // the hook's event still says the old number
  });

  it("a fee one unit too high is refused even though the split of it is consistent", () => {
    const c = load("trade-set1-sell");
    const set = c.sets[0]!;
    const mint = c.receipt.logs.find((l) => l.address === set.poolManager && l.topics[2] === pad(set.hook as `0x${string}`) && l.topics.length === 4)!;
    const [caller, amount] = words(mint.data);
    mint.data = enc(caller!, amount! + 1n);
    const r = buildTradeReceipt(c);
    expect(row(r, "total")).toMatchObject({ result: "mismatch", difference: "1" });
    expect(r.firstDifference).toMatch(/^The fee charged is 1 unit more/);
  });
});

describe("synthetic: what cannot be read is unknown, never passed", () => {
  it("no archive state: the seat is unknown; the discount is only inferred and says so", () => {
    const c = load("trade-set2-sell-sitter");
    c.history.referralShareBps = null;
    for (const k of Object.keys(c.history.sitterRouters)) c.history.sitterRouters[k] = null;
    for (const k of Object.keys(c.history.seats)) c.history.seats[k] = { seatedSince: null, balance: null };
    c.history.failed = { multicall: "missing trie node" };
    const r = buildTradeReceipt(c);
    const s = check(r, "trade.sitter_discount");
    expect(s.result).toBe("unknown");
    expect(s.reason).toMatch(/could not be reconstructed/);
    expect(s.reason).toMatch(/Inferred: 12 bps/);
    expect(r.unknowns.map((u) => u.field)).toContain("rates.waiverBps");
    // the split given the inferred rate still agrees, and is labelled as resting on the inference
    expect(row(r, "creator").result).toBe("pass");
    expect(check(r, "trade.fee_total").assumptions.join(" ")).toMatch(/Inferred/);
  });

  it("a change earlier in the same block makes the seat unknown", () => {
    const c = load("trade-set2-sell-sitter");
    c.history.changedEarlierInBlock = true;
    expect(check(buildTradeReceipt(c), "trade.sitter_discount").result).toBe("unknown");
  });

  it("an untrusted router gets no discount: the real discounted fee then mismatches", () => {
    const c = load("trade-set2-sell-sitter");
    for (const k of Object.keys(c.history.sitterRouters)) c.history.sitterRouters[k] = false;
    const r = buildTradeReceipt(c);
    expect(r.rates.waiverBps).toBe(0);
    expect(row(r, "total").result).toBe("mismatch");
  });

  it("seat times: 0, 15, 30 and 31 days against the same pool terms", () => {
    const base = load("trade-set2-sell-sitter");
    const key = Object.keys(base.history.seats)[0]!;
    const want = [
      [0, 0],
      [15, 37],
      [30, 75],
      [31, 75],
    ] as const; // 150 bps creator rate, 50% discount: 75 bps at 30 days and no more after
    for (const [days, bps] of want) {
      const c = clone(base);
      c.history.seats[key]!.seatedSince = c.block.timestamp - days * 86_400;
      expect(buildTradeReceipt(c).rates.waiverBps).toBe(bps);
    }
  });

  it("a wallet that no longer holds the coins sold gets no discount", () => {
    const c = load("trade-set2-sell-sitter");
    const key = Object.keys(c.history.seats)[0]!;
    c.history.seats[key]!.balance = "1";
    expect(buildTradeReceipt(c).rates.waiverBps).toBe(0);
  });

  it("a reorganised block: nothing passes", () => {
    const c = load("trade-set1-buy");
    c.canonicalHash = "0x" + "ab".repeat(32);
    const r = buildTradeReceipt(c);
    expect(check(r, "trade.receipt")).toMatchObject({ result: "unknown", reasonCode: "reorged" });
    expect(r.summary.pass).toBe(0);
    expect(r.rows.every((x) => x.result === "unknown")).toBe(true);
  });

  it("a reverted transaction", () => {
    const c = load("trade-set1-buy");
    c.receipt.status = "reverted";
    expect(check(buildTradeReceipt(c), "trade.receipt").result).toBe("mismatch");
  });

  it("a transaction with no BNBench trade", () => {
    const c = load("trade-set1-buy");
    c.receipt.logs = c.receipt.logs.filter((l) => !c.sets.some((s) => s.hook === l.address));
    expect(() => buildTradeReceipt(c)).toThrowError(/no trade/);
  });
});

describe("synthetic: referrals on a second-set trade (mainnet has none recorded yet)", () => {
  const REFERRER = "0x00000000000000000000000000000000000000aa";
  const withReferrer = (shareBps: number) => {
    const c = load("trade-set2-buy");
    const a = accruedOf(c);
    const [creator, protocol] = words(a.data);
    const referral = (protocol! * BigInt(shareBps)) / 10_000n;
    a.topics[2] = pad(REFERRER);
    a.data = enc(creator!, protocol! - referral, referral);
    c.history.referralShareBps = shareBps;
    return { c, protocol: protocol!, referral };
  };

  it("present: 30% of the protocol's part, and nothing taken from the creator", () => {
    const { c, protocol, referral } = withReferrer(3000);
    const r = buildTradeReceipt(c);
    expect(row(r, "referrer")).toMatchObject({ result: "pass", recipient: REFERRER });
    expect(row(r, "referrer").observed?.raw).toBe(referral.toString());
    expect(row(r, "protocol").observed?.raw).toBe((protocol - referral).toString());
    expect(row(r, "creator").result).toBe("pass");
    expect(r.summary.mismatch).toBe(0);
  });

  it("the rate in force at the trade's block is used, not today's", () => {
    const { c } = withReferrer(2000);
    expect(buildTradeReceipt(c).rates.referralShareBps).toBe(2000);
    expect(buildTradeReceipt(c).summary.mismatch).toBe(0);
    c.history.referralShareBps = 3000; // as if the report had used a later rate
    const r = buildTradeReceipt(c);
    expect(row(r, "referrer").result).toBe("mismatch");
    expect(row(r, "protocol").result).toBe("mismatch");
    expect(row(r, "total").result).toBe("pass"); // no double counting: the fee itself is untouched
  });

  it("rate unreadable: the two rows are unknown, the rest still checked", () => {
    const { c } = withReferrer(3000);
    c.history.referralShareBps = null;
    const r = buildTradeReceipt(c);
    expect(row(r, "referrer").result).toBe("unknown");
    expect(row(r, "protocol").result).toBe("unknown");
    expect(row(r, "creator").result).toBe("pass");
    expect(row(r, "total").result).toBe("pass");
  });

  it("absent: no referral row to pay", () => {
    const r = buildTradeReceipt(load("trade-set2-buy"));
    expect(row(r, "referrer")).toMatchObject({ result: "pass", recipient: null });
    expect(row(r, "referrer").observed?.raw).toBe("0");
  });
});
