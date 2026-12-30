import { describe, expect, it } from "vitest";
import { getSqrtPriceAtTick, MAX_SQRT_PRICE, MAX_TICK, maxUsableTick, MIN_SQRT_PRICE, MIN_TICK } from "./tickmath.js";

/**
 * Values printed by Uniswap v4's own TickMath.getSqrtPriceAtTick (contracts/lib/v4-core), run with a forge
 * script on 2026-12-30. -237800 and -217000 are also the opening prices in mainnet Initialize logs.
 */
const SOLIDITY: [number, string][] = [
  [-887272, "4295128739"],
  [-887200, "4310618292"],
  [-400000, "163464786360687385626"],
  [-299400, "24992876168055781898707"],
  [-237800, "543721322754045796778579"],
  [-217000, "1538225632921245992553816"],
  [-138200, "79077831700698859920587082"],
  [-201, "78435946643517232889707881140"],
  [-200, "78439868342809377387252074393"],
  [-1, "79224201403219477170569942574"],
  [0, "79228162514264337593543950336"],
  [1, "79232123823359799118286999568"],
  [200, "80024378775772204256025656563"],
  [300000, "258804076732718222382218977114942914"],
  [887200, "1456195216270955103206513029158776779468408838535"],
  [887272, "1461446703485210103287273052203988822378723970342"],
];

describe("getSqrtPriceAtTick", () => {
  it.each(SOLIDITY)("tick %i equals the Solidity library", (tick, want) => {
    expect(getSqrtPriceAtTick(tick).toString()).toBe(want);
  });
  it("matches the library's own bounds", () => {
    expect(getSqrtPriceAtTick(MIN_TICK)).toBe(MIN_SQRT_PRICE);
    expect(getSqrtPriceAtTick(MAX_TICK)).toBe(MAX_SQRT_PRICE);
  });
  it("refuses a tick out of range or not whole", () => {
    expect(() => getSqrtPriceAtTick(MAX_TICK + 1)).toThrow();
    expect(() => getSqrtPriceAtTick(MIN_TICK - 1)).toThrow();
    expect(() => getSqrtPriceAtTick(1.5)).toThrow();
  });
  it("maxUsableTick(200) is 887200", () => {
    expect(maxUsableTick(200)).toBe(887_200);
  });
});
