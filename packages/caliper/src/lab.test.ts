import { describe, expect, it } from "vitest";
import { exampleAllocation, judgeAllocation, shiftUnits } from "./lab.js";

describe("required example", () => {
  const a = exampleAllocation();
  it("splits 12,500 as 6,000 / 4,000 / 1,750 / 750", () => {
    expect([a.fee, a.creator, a.buyback, a.protocolNet, a.referral]).toEqual([12_500n, 6_000n, 4_000n, 1_750n, 750n]);
  });
  const good = { creator: a.creator, buyback: a.buyback, protocol: a.protocolNet, referrer: a.referral };
  it("fails two recipient checks when one unit moves, although the total agrees", () => {
    const j = judgeAllocation(a, shiftUnits(good, "creator", "buyback", 1n));
    expect(j.totalAgrees).toBe(true);
    expect(j.failed).toBe(2);
    expect(j.sentences).toEqual(["The creator received 1 unit too little.", "The buyback budget received 1 extra unit."]);
  });
  it("and the reverse change", () => {
    const j = judgeAllocation(a, shiftUnits(good, "buyback", "creator", 1n));
    expect(j.totalAgrees).toBe(true);
    expect(j.failed).toBe(2);
    expect(j.sentences).toEqual(["The creator received 1 extra unit.", "The buyback budget received 1 unit too little."]);
  });
  it("passes untouched", () => {
    expect(judgeAllocation(a, good).failed).toBe(0);
  });
});
