import { describe, expect, it } from "vitest";
import type { ReferenceBuild } from "./capture.js";
import { addressWord, eip712Immutables, expectedImmutables, matchCode, shortStringWord, uintWord } from "./codematch.js";
import { loadCoin, references } from "./fixtures.testutil.js";

const word = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

/** A tiny build: 4 code bytes, a 32-byte immutable, 4 code bytes, the same immutable again. */
const build: ReferenceBuild = {
  name: "test/Tiny",
  source: "test",
  compiler: "0",
  optimizerRuns: 0,
  evmVersion: "cancun",
  viaIr: false,
  template: "0x" + "60016002" + "00".repeat(32) + "60036004" + "00".repeat(32),
  templateHash: "0x",
  immutables: { "Tiny.x": [{ start: 4, length: 32 }, { start: 40, length: 32 }] },
  artifactSha256: "0x",
};
const code = (a: number, b = a, tail = "60036004") => "0x" + "60016002" + word(a) + tail + word(b);

describe("matchCode", () => {
  it("matches when every byte and the computed immutable agree", () => {
    const m = matchCode(code(7), build, { "Tiny.x": "0x" + word(7) });
    expect(m.match).toBe("match");
    expect(m.immutables).toEqual([{ name: "Tiny.x", expected: "0x" + word(7), observed: "0x" + word(7), status: "matched" }]);
  });
  it("reports the first differing byte outside the immutables", () => {
    const m = matchCode(code(7, 7, "60036005"), build, { "Tiny.x": "0x" + word(7) });
    expect(m).toMatchObject({ match: "mismatch", firstDiffOffset: 39 });
  });
  it("a wrong immutable is a mismatch at that slot, never skipped", () => {
    const m = matchCode(code(8), build, { "Tiny.x": "0x" + word(7) });
    expect(m).toMatchObject({ match: "mismatch", firstDiffOffset: 4 });
    expect(m.immutables[0]!.status).toBe("mismatch");
  });
  it("an immutable that differs between its own slots is a mismatch", () => {
    const m = matchCode(code(7, 8), build, { "Tiny.x": "0x" + word(7) });
    expect(m.match).toBe("mismatch");
    expect(m.immutables[0]!.status).toBe("inconsistent");
  });
  it("a value that cannot be computed is reported as observed, not matched", () => {
    const m = matchCode(code(9), build, { "Tiny.x": null });
    expect(m.match).toBe("match");
    expect(m.immutables[0]).toMatchObject({ status: "observed", expected: null, observed: "0x" + word(9) });
  });
  it("different length, empty code and a missing expectation", () => {
    expect(matchCode(code(7) + "00", build, { "Tiny.x": "0x" + word(7) })).toMatchObject({ match: "mismatch", firstDiffOffset: 72 });
    expect(matchCode("0x", build, { "Tiny.x": null })).toMatchObject({ match: "mismatch", reason: "The address has no code." });
    expect(() => matchCode(code(7), build, {})).toThrow(/no expected value/);
  });
});

describe("expected immutables", () => {
  it("short strings as OpenZeppelin v5 stores them", () => {
    expect(shortStringWord("1")).toBe("0x31" + "00".repeat(30) + "01");
    expect(shortStringWord("")).toBe("0x" + "00".repeat(32));
    expect(shortStringWord("a".repeat(31))).toBe("0x" + "61".repeat(31) + "1f");
    // 32 bytes or more: the fallback sentinel, the string itself lives in storage
    expect(shortStringWord("a".repeat(32))).toBe(uintWord(255));
  });
  it("EIP-712 fields are bound to the chain and the address", () => {
    const a = eip712Immutables({ name: "X", version: "1", chainId: 56, self: "0x" + "11".repeat(20) });
    const b = eip712Immutables({ name: "X", version: "1", chainId: 97, self: "0x" + "11".repeat(20) });
    expect(a["EIP712._cachedDomainSeparator"]).not.toBe(b["EIP712._cachedDomainSeparator"]);
    expect(a["EIP712._cachedThis"]).toBe(addressWord("0x" + "11".repeat(20)));
  });
});

describe("mainnet code (recorded 2026-12-30)", () => {
  const refs = references();
  for (const name of ["coin-56-set1-bnbench", "coin-56-set2-bnbench", "coin-56-set2-fine"] as const) {
    it(`${name}: token, launchpad, hook, fee vault, router, bridge and Uniswap's PoolManager equal their reference builds`, () => {
      const c = loadCoin(name);
      for (const role of ["token", "launchpad", "hook", "feeVault", "router", "bridge", "poolManager"] as const) {
        const address = role === "token" ? c.token : c.set[role];
        const b = refs.builds.find((x) => x.name === refs.roles[`${c.set.contractSet}.${role}`])!;
        const m = matchCode(c.code.find((x) => x.address === address)!.code, b, expectedImmutables(role, c.set, 56, { address: c.token, name: c.state.token.name! }));
        expect([role, m.match, m.reason]).toEqual([role, "match", null]);
        // the only value not computed: who deployed the first set's hook
        expect(m.immutables.filter((i) => i.status !== "matched").map((i) => i.name)).toEqual(role === "hook" && c.set.contractSet === 1 ? ["BNBenchHook.deployer"] : []);
      }
    });
  }
  it("on a network this repository names no PancakeSwap router for, those router values are observed", () => {
    const c = loadCoin("coin-56-set2-bnbench");
    const e = expectedImmutables("router", c.set, 97);
    expect(e["BNBenchRouterV2.pancakeRouter"]).toBeNull();
    expect(e["BNBenchRouterV2.wbnb"]).toBeNull();
  });
});
