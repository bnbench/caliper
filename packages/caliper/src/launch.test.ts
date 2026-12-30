/**
 * Offline tests from recorded mainnet captures (fixtures/README.md). No network.
 *
 * Each mutation changes one field of a real capture and asserts the exact set of checks whose result
 * changes. A mutation that changed more than its own checks, or none, fails the test.
 */
import { describe, expect, it } from "vitest";
import type { CoinCapture } from "./capture.js";
import { clone, loadCoin } from "./fixtures.testutil.js";
import { amount0ForLiquidity, buildLaunchSection, liquidityForAmount0, TOTAL_SUPPLY } from "./launch.js";
import { poolIdOf } from "./poolid.js";
import { getSqrtPriceAtTick } from "./tickmath.js";
import { buildUnsupported, unsupportedReason } from "./unsupported.js";
import type { CheckResult } from "./types.js";

const NAMES = ["coin-56-set1-bnbench", "coin-56-set2-bnbench", "coin-56-set2-fine"] as const;
type Name = (typeof NAMES)[number];

const results = (c: CoinCapture): Record<string, CheckResult> => Object.fromEntries(buildLaunchSection(c).checks.map((k) => [k.id, k.result]));

/** Checks whose result differs between the recorded capture and the mutated one. */
function flips(name: Name, mutate: (c: CoinCapture) => void): Record<string, string> {
  const base = loadCoin(name);
  const changed = clone(base);
  mutate(changed);
  const a = results(base);
  const b = results(changed);
  const out: Record<string, string> = {};
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[id] !== b[id]) out[id] = `${a[id] ?? "absent"} -> ${b[id] ?? "absent"}`;
  return out;
}

const TOPIC = {
  tokenCreated: (c: CoinCapture) => c.launch!.receipt.logs.find((l) => l.address === c.set.launchpad && l.topics[1]?.endsWith(c.token.slice(2)) && l.data.length > 500)!,
};

/** Flip one hex digit of a byte at `offset` (in bytes) of 0x-prefixed code. */
function flipByte(code: string, offset: number): string {
  const i = 2 + offset * 2;
  const d = code[i] === "0" ? "1" : "0";
  return code.slice(0, i) + d + code.slice(i + 1);
}

describe("recorded mainnet coins", () => {
  it.each(NAMES)("%s: every check passes or does not apply; no mismatch, nothing unknown", (name) => {
    const s = buildLaunchSection(loadCoin(name));
    expect(s.checks.filter((k) => k.result === "mismatch").map((k) => k.id)).toEqual([]);
    expect(s.checks.filter((k) => k.result === "unknown").map((k) => k.id)).toEqual([]);
    expect(s.checks.filter((k) => k.result === "pending").map((k) => k.id)).toEqual([]);
    expect(new Set(s.checks.map((k) => k.id)).size).toBe(s.checks.length);
    // every pass names where its evidence is
    for (const k of s.checks.filter((x) => x.result === "pass")) expect([k.id, k.sources.length > 0]).toEqual([k.id, true]);
    // all seven contracts equal their reference builds, Uniswap's PoolManager included
    expect(s.contracts.map((x) => `${x.role}:${x.match}`)).toEqual(["token:match", "launchpad:match", "hook:match", "feeVault:match", "router:match", "bridge:match", "poolManager:match"]);
    expect(s.contracts.find((x) => x.role === "poolManager")!.reference).toBe("uniswap/PoolManager");
    // powers are stated from code only because the code matched
    expect(s.powers.every((p) => p.basis === "code")).toBe(true);
    expect(s.powers.filter((p) => p.kind === "mutable").every((p) => p.holder !== null)).toBe(true);
  });

  it("the official coin: set 1, launched through the router with a dev buy", () => {
    const c = loadCoin("coin-56-set1-bnbench");
    const s = buildLaunchSection(c);
    expect(s.coin).toMatchObject({
      token: "0x1168c69d4c7e961af6d22c63205088c02323c0be",
      symbol: "BNBENCH",
      contractSet: 1,
      launchKind: "router",
      launchTo: c.set.router,
      launchTx: "0xab24d0edb8b0c728a822b3b00fb917f75db69e91f03b5d09f7bcaf28788d0f34",
      launchBlock: 139174287,
    });
    expect(s.pool).toMatchObject({
      poolId: "0xbe196bb77e90061080b6db29df724ec509c20a2f2adb5d8aa04de93c6e84dd78",
      lpFee: 0,
      tickSpacing: 200,
      creatorFeeBps: 200,
      protocolFeeBps: 25,
      buybackShareBps: 0,
      sitterDiscountBps: 0,
      sniperFeeBps: 0,
      tickLower: -237800,
      tickUpper: 887200,
      liquidity: "6862727917691559853454",
      deposited: "999999999999999999999892970",
      dust: "107030",
    });
    const r = results(c);
    expect(r["launch.dev_buy"]).toBe("pass");
    expect(r["launch.sitter_discount"]).toBe("not_applicable");
  });

  it("a set-2 coin sent straight to the launchpad, listed as a Satoshi launch, no dev buy", () => {
    const c = loadCoin("coin-56-set2-fine");
    const s = buildLaunchSection(c);
    expect(s.coin).toMatchObject({ contractSet: 2, launchKind: "direct", launchTo: c.set.launchpad, labels: ["satoshi"] });
    expect(s.pool).toMatchObject({ creatorFeeBps: 50, protocolFeeBps: 25, buybackShareBps: 10000, tickLower: -217000, dust: "21645" });
    expect(results(c)["launch.dev_buy"]).toBe("not_applicable");
  });

  it("two coins with the same ticker on different sets are told apart by address", () => {
    const one = buildLaunchSection(loadCoin("coin-56-set1-bnbench"));
    const two = buildLaunchSection(loadCoin("coin-56-set2-bnbench"));
    expect([one.coin.symbol, two.coin.symbol]).toEqual(["BNBENCH", "BNBENCH"]);
    expect([one.coin.contractSet, two.coin.contractSet]).toEqual([1, 2]);
    expect(one.coin.token).not.toBe(two.coin.token);
    expect(one.pool!.hook).not.toBe(two.pool!.hook);
    expect(one.pool!.poolId).not.toBe(two.pool!.poolId);
    expect([one.pool!.creatorFeeBps, two.pool!.creatorFeeBps]).toEqual([200, 100]);
    // the same-ticker set-2 coin judged against set 1's contracts does not pass as a set-1 coin
    const set1 = loadCoin("coin-56-set1-bnbench").set;
    const f = flips("coin-56-set2-bnbench", (c) => {
      c.set = set1;
    });
    expect(f["identity.emitter"]).toBe("pass -> mismatch");
    expect(f["identity.set"]).toBe("pass -> unknown");
    expect(f["code.token"]).toBe("pass -> mismatch");
    expect(f["launch.pool_id"]).toBe("pass -> mismatch");
  });
});

describe("one field changed at a time", () => {
  it("the page shows a creator fee 1 bps off", () => {
    for (const name of NAMES) {
      expect(flips(name, (c) => void (c.index.coin.creatorFeeBps += 1))).toEqual({ "launch.creator_fee": "pass -> mismatch" });
    }
  });
  it("the page shows a protocol fee 1 bps off", () => {
    expect(flips("coin-56-set2-fine", (c) => void (c.index.coin.protocolFeeBps -= 1))).toEqual({ "launch.protocol_fee": "pass -> mismatch" });
  });
  it("the page shows another buyback share, sitter discount, surcharge or creator", () => {
    expect(flips("coin-56-set2-fine", (c) => void (c.index.coin.buybackShareBps = 5000))).toEqual({ "launch.buyback_share": "pass -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.index.coin.sitterDiscountBps = 0))).toEqual({ "launch.sitter_discount": "pass -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.index.coin.sniperDuration = 600))).toEqual({ "launch.sniper": "pass -> mismatch" });
    expect(flips("coin-56-set1-bnbench", (c) => void (c.index.coin.sitterDiscountBps = 5000))).toEqual({ "launch.sitter_discount": "not_applicable -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.index.coin.creator = "0x" + "12".repeat(20)))).toEqual({ "launch.creator": "pass -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.index.coin.metadataHash = "0x" + "12".repeat(32)))).toEqual({ "launch.metadata_hash": "pass -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.index.coin.startTick = -217200))).toEqual({ "launch.start_tick": "pass -> mismatch" });
  });

  it("the launch log comes from another contract (wrong emitter)", () => {
    for (const name of NAMES) {
      const f = flips(name, (c) => {
        TOPIC.tokenCreated(c).address = "0x" + "ab".repeat(20);
      });
      // the set is told from the emitter, so it can no longer be told
      expect(f).toEqual({ "identity.emitter": "pass -> mismatch", "identity.set": "pass -> unknown" });
    }
  });

  it("the page names a pool id computed with another hook", () => {
    const other = loadCoin("coin-56-set1-bnbench").set.hook;
    const f = flips("coin-56-set2-bnbench", (c) => {
      c.index.coin.poolId = poolIdOf({ currency0: c.token, currency1: c.set.btcb, fee: 0, tickSpacing: 200, hooks: other });
    });
    expect(f).toEqual({ "launch.pool_id": "pass -> mismatch" });
  });

  it("the launch position holds less liquidity today", () => {
    for (const name of NAMES) {
      const f = flips(name, (c) => {
        c.state.pool.positionLiquidity = (BigInt(c.state.pool.positionLiquidity!) - 1n).toString();
      });
      expect(f).toEqual({ "pool.position_today": "pass -> mismatch" });
    }
  });

  it("one byte of the token's code changed, outside the immutables", () => {
    for (const name of NAMES) {
      const base = loadCoin(name);
      const mutated = clone(base);
      const t = mutated.code.find((x) => x.address === mutated.token)!;
      t.code = flipByte(t.code, 100);
      const s = buildLaunchSection(mutated);
      expect(flips(name, (c) => void (c.code.find((x) => x.address === c.token)!.code = t.code))).toEqual({
        "code.token": "pass -> mismatch",
        "launch.fixed_supply_code": "pass -> mismatch",
      });
      expect(s.contracts.find((x) => x.role === "token")).toMatchObject({ match: "mismatch", firstDiffOffset: 100 });
      // what the token can do is no longer stated from code
      expect(s.powers.filter((p) => p.contract === mutated.token).every((p) => p.basis === "observed")).toBe(true);
      expect(s.powers.filter((p) => p.contract === mutated.set.bridge).every((p) => p.basis === "code")).toBe(true);
    }
  });

  it("an immutable slot of the hook changed", () => {
    for (const name of NAMES) {
      const base = loadCoin(name);
      const build = base.references.builds.find((b) => b.name === base.references.roles[`${base.set.contractSet}.hook`])!;
      const slot = Object.entries(build.immutables).find(([n]) => n.endsWith(".feeVault"))![1][0]!;
      const f = flips(name, (c) => {
        const h = c.code.find((x) => x.address === c.set.hook)!;
        h.code = flipByte(h.code, slot.start + 31);
      });
      expect(f).toEqual({ "code.hook": "pass -> mismatch", "pool.liquidity_locked_code": "pass -> mismatch" });
    }
  });

  it("an immutable slot of the token changed (its permit domain)", () => {
    const f = flips("coin-56-set1-bnbench", (c) => {
      const build = c.references.builds.find((b) => b.name === "set1/RuneToken")!;
      const slot = build.immutables["EIP712._cachedDomainSeparator"]![0]!;
      const t = c.code.find((x) => x.address === c.token)!;
      t.code = flipByte(t.code, slot.start);
    });
    expect(f).toEqual({ "code.token": "pass -> mismatch", "launch.fixed_supply_code": "pass -> mismatch" });
  });

  it("the receipt's block is no longer the chain's block at that height", () => {
    for (const name of NAMES) {
      expect(flips(name, (c) => void (c.launch!.block.blockHash = "0x" + "cd".repeat(32)))).toEqual({ "identity.launch_receipt": "pass -> mismatch" });
    }
  });
  it("the launch transaction reverted", () => {
    expect(flips("coin-56-set2-fine", (c) => void (c.launch!.receipt.status = "reverted"))).toEqual({ "identity.launch_receipt": "pass -> mismatch" });
  });

  it("a failed read is unknown, with the read named, and proves nothing", () => {
    const fail = (path: string, set: (c: CoinCapture) => void) => (c: CoinCapture) => {
      set(c);
      c.state.failed[path] = "execution reverted";
    };
    expect(flips("coin-56-set2-bnbench", fail("token.totalSupply", (c) => void (c.state.token.totalSupply = null)))).toEqual({ "launch.supply": "pass -> unknown" });
    expect(flips("coin-56-set2-bnbench", fail("pool.positionLiquidity", (c) => void (c.state.pool.positionLiquidity = null)))).toEqual({ "pool.position_today": "pass -> unknown" });
    expect(flips("coin-56-set1-bnbench", fail("poolConfig", (c) => void (c.state.poolConfig = null)))).toEqual({ "pool.config_today": "pass -> unknown" });
    expect(flips("coin-56-set1-bnbench", fail("feeVault.hook", (c) => void (c.state.feeVault.hook = null)))).toEqual({ "pool.wiring_today": "pass -> unknown" });

    const c = loadCoin("coin-56-set2-bnbench");
    fail("token.totalSupply", (x) => void (x.state.token.totalSupply = null))(c);
    const k = buildLaunchSection(c).checks.find((x) => x.id === "launch.supply")!;
    expect(k.reason).toContain("token.totalSupply");
    expect(k.reason).toContain("execution reverted");

    // an owner that could not be read is shown as not read; the power is still listed
    const d = loadCoin("coin-56-set2-bnbench");
    d.state.bridge.owner = null;
    const p = buildLaunchSection(d).powers.find((x) => x.id === "bridge.owner")!;
    expect(p).toMatchObject({ kind: "mutable", holder: null });
  });

  it("the hook's stored terms differ today from the launch", () => {
    expect(flips("coin-56-set2-bnbench", (c) => void (c.state.poolConfig!.creatorFeeBps += 1))).toEqual({ "pool.config_today": "pass -> mismatch" });
    expect(flips("coin-56-set2-bnbench", (c) => void (c.state.launchpad.hook = "0x" + "ee".repeat(20)))).toEqual({ "pool.wiring_today": "pass -> mismatch" });
  });

  it("the total supply read today is one unit higher", () => {
    expect(flips("coin-56-set1-bnbench", (c) => void (c.state.token.totalSupply = (TOTAL_SUPPLY + 1n).toString()))).toEqual({ "launch.supply": "pass -> mismatch" });
    expect(flips("coin-56-set1-bnbench", (c) => void (c.state.token.decimals = 9))).toEqual({ "launch.supply": "pass -> mismatch" });
  });
});

describe("reference builds", () => {
  it("without a PoolManager build its code is unknown, never passed", () => {
    const c = loadCoin("coin-56-set2-fine");
    c.references = { ...c.references, roles: Object.fromEntries(Object.entries(c.references.roles).filter(([k]) => !k.endsWith(".poolManager"))) };
    const s = buildLaunchSection(c);
    expect(s.checks.find((k) => k.id === "code.poolManager")).toMatchObject({ result: "unknown", reasonCode: "no_reference" });
    expect(s.contracts.find((x) => x.role === "poolManager")).toMatchObject({ match: "no_reference", reference: null });
  });
  it("code that was not read is unknown", () => {
    const c = loadCoin("coin-56-set2-fine");
    c.code = c.code.filter((x) => x.address !== c.set.hook);
    const r = results(c);
    expect(r["code.hook"]).toBe("unknown");
    expect(r["pool.liquidity_locked_code"]).toBe("unknown");
  });
  it("one byte of the PoolManager's code changed", () => {
    expect(
      flips("coin-56-set1-bnbench", (c) => {
        const pm = c.code.find((x) => x.address === c.set.poolManager)!;
        pm.code = flipByte(pm.code, 5000);
      }),
    ).toEqual({ "code.poolManager": "pass -> mismatch" });
  });
});

describe("no launch, or not ours", () => {
  it("without the launch receipt nothing about the launch passes", () => {
    const c = loadCoin("coin-56-set2-bnbench");
    c.launch = null;
    c.launchMissing = "The node did not return the launch transaction.";
    const s = buildLaunchSection(c);
    expect(s.pool).toBeNull();
    expect(s.coin.launchKind).toBe("unknown");
    const passed = s.checks.filter((k) => k.result === "pass").map((k) => k.id);
    expect(passed.every((id) => id.startsWith("code."))).toBe(true);
    expect(s.checks.find((k) => k.id === "identity.launch_receipt")).toMatchObject({ result: "unknown", reasonCode: "launch_not_read" });
  });

  it("a token that is not in the launch transaction passes no launch check", () => {
    const c = loadCoin("coin-56-set2-bnbench");
    const foreign = "0x" + "77".repeat(20);
    c.code = c.code.map((x) => (x.address === c.token ? { ...x, address: foreign } : x));
    c.token = foreign;
    const s = buildLaunchSection(c);
    const r = Object.fromEntries(s.checks.map((k) => [k.id, k.result]));
    expect(r["identity.emitter"]).toBe("mismatch");
    expect(r["code.token"]).toBe("mismatch");
    expect(s.pool).toBeNull();
    for (const id of ["identity.set", "launch.pool_id", "launch.currency_order", "launch.pair", "launch.hook", "launch.supply", "launch.liquidity", "launch.deposit", "launch.creator_fee", "launch.protocol_fee", "launch.creator", "launch.metadata_hash", "launch.fixed_supply_code", "pool.position_today", "pool.config_today"]) {
      expect([id, r[id] === "pass"]).toEqual([id, false]);
    }
  });

  it("an unsupported token gets a reason and observations, and no checks", () => {
    const network = { chainId: 56, name: "BNB Smart Chain", testnet: false };
    const basics = {
      at: { chainId: 56, blockNumber: 1, blockHash: "0x" + "00".repeat(32), timestamp: 1 },
      name: "Other",
      symbol: "BNBENCH",
      decimals: 18,
      totalSupply: "1",
      owner: null,
      codeHash: "0x" + "11".repeat(32),
      proxyImplementation: null,
      proxyAdmin: null,
      failed: { owner: "execution reverted" },
    } as never;
    const u = buildUnsupported({ network, token: "0x" + "AB".repeat(20), reasonCode: "not_bnbench_launch", basics, generatedAt: 5 });
    expect(u).toMatchObject({ schema: "caliper-unsupported/1", token: "0x" + "ab".repeat(20), reasonCode: "not_bnbench_launch", seeAlso: [] });
    expect(u.reason).toMatch(/nothing was checked/);
    expect(JSON.stringify(u)).not.toMatch(/"result"|"pass"|verified/i);
    expect("checks" in u).toBe(false);

    const cas = buildUnsupported({ network, token: "0x" + "ab".repeat(20), reasonCode: "cas20_set_coin", basics, generatedAt: 5 });
    expect(cas.seeAlso[0]).toEqual({ label: "CAS20 check", path: `/cas20/0x${"ab".repeat(20)}` });
    expect(buildUnsupported({ network, token: "0x12", reasonCode: "bad_address", basics, generatedAt: 5 }).basics).toBeNull();
    expect(unsupportedReason({ ...(basics as object), codeHash: null } as never)).toBe("not_a_contract");
    expect(unsupportedReason(basics)).toBe("not_bnbench_launch");
  });
});

describe("launch arithmetic", () => {
  it("liquidity and deposit of the real launches, recomputed", () => {
    const hi = getSqrtPriceAtTick(887200);
    for (const [tick, liquidity, deposit] of [
      [-237800, 6862727917691559853454n, 999999999999999999999892970n],
      [-217000, 19415137043526686906818n, 999999999999999999999978355n],
    ] as const) {
      const lo = getSqrtPriceAtTick(tick);
      expect(liquidityForAmount0(lo, hi, TOTAL_SUPPLY)).toBe(liquidity);
      expect(amount0ForLiquidity(lo, hi, liquidity)).toBe(deposit);
    }
  });
});
