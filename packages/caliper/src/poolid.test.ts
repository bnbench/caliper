import { describe, expect, it } from "vitest";
import { loadCoin } from "./fixtures.testutil.js";
import { currencyId, decodeSlot0, poolIdOf, poolLiquiditySlot, poolStateSlot, positionKey, positionSlot } from "./poolid.js";

describe("pool id and storage slots", () => {
  it("recomputes the pool ids of three mainnet pools", () => {
    for (const name of ["coin-56-set1-bnbench", "coin-56-set2-bnbench", "coin-56-set2-fine"] as const) {
      const c = loadCoin(name);
      expect(poolIdOf({ currency0: c.token, currency1: c.set.btcb, fee: 0, tickSpacing: 200, hooks: c.set.hook })).toBe(c.index.coin.poolId);
    }
  });
  it("any field of the key changes the id", () => {
    const k = { currency0: "0x" + "11".repeat(20), currency1: "0x" + "22".repeat(20), fee: 0, tickSpacing: 200, hooks: "0x" + "33".repeat(20) };
    const id = poolIdOf(k);
    expect(poolIdOf({ ...k, fee: 1 })).not.toBe(id);
    expect(poolIdOf({ ...k, tickSpacing: 60 })).not.toBe(id);
    expect(poolIdOf({ ...k, hooks: "0x" + "34".repeat(20) })).not.toBe(id);
    expect(poolIdOf({ ...k, currency0: k.currency1, currency1: k.currency0 })).not.toBe(id);
    // case of the hex does not
    expect(poolIdOf({ ...k, hooks: k.hooks.toUpperCase().replace("0X", "0x") })).toBe(id);
  });
  it("slots are distinct and derived from the pool id", () => {
    const id = "0x" + "ab".repeat(32);
    const state = poolStateSlot(id);
    expect(BigInt(poolLiquiditySlot(id))).toBe(BigInt(state) + 3n);
    const key = positionKey("0x" + "11".repeat(20), -217000, 887200, "0x" + "00".repeat(32));
    expect(positionKey("0x" + "11".repeat(20), -217200, 887200, "0x" + "00".repeat(32))).not.toBe(key);
    expect(positionSlot(id, key)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(positionSlot(id, key)).not.toBe(state);
  });
  it("decodes slot0 and the ERC-6909 id", () => {
    const sqrt = 1538225632921245992553816n;
    const tick = -217000;
    const word = (BigInt.asUintN(24, BigInt(tick)) << 160n) | sqrt;
    expect(decodeSlot0("0x" + word.toString(16).padStart(64, "0"))).toEqual({ sqrtPriceX96: sqrt, tick });
    expect(currencyId("0x" + "00".repeat(19) + "ff")).toBe(255n);
  });
});
