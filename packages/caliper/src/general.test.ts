import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GENERAL_DETAILS, GENERAL_LABELS, GENERAL_QUESTIONS, GENERAL_SCOPES, buildGeneral, fillText, mainPair, revertText, type GeneralCapture, type Observation } from "./general.js";
import { POWER_SIGNATURES, pushedSelectors, selectorOf, signaturesFound } from "./selectors.js";
import { TRADE_PROBE_CODE, TRADE_PROBE_SHA256 } from "./probe.js";
import { createHash } from "node:crypto";

/** Captures recorded from BNB Smart Chain on 2026-12-30 with `caliper check`: real tokens, real simulated trades. */
const load = (name: string): GeneralCapture => JSON.parse(readFileSync(new URL(`../fixtures/general-56-${name}.json`, import.meta.url), "utf8"));
const byId = (c: GeneralCapture): Record<string, Observation> => Object.fromEntries(buildGeneral(c).observations.map((o) => [o.id, o]));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("selectors in code", () => {
  it("knows the selectors of well-known functions", () => {
    expect(selectorOf("transfer(address,uint256)")).toBe("a9059cbb");
    expect(selectorOf("mint(address,uint256)")).toBe("40c10f19");
    expect(selectorOf("owner()")).toBe("8da5cb5b");
  });

  it("reads PUSH4 constants and skips the data of longer pushes", () => {
    // PUSH4 a9059cbb ; PUSH32 <32 bytes holding 63 40c10f19 inside> ; PUSH4 8da5cb5b
    const inside = "6340c10f19".padEnd(64, "0");
    const code = "0x63a9059cbb" + "7f" + inside + "638da5cb5b";
    const found = pushedSelectors(code);
    expect([...found].sort()).toEqual(["8da5cb5b", "a9059cbb"]);
    expect(pushedSelectors(null).size).toBe(0);
    expect(pushedSelectors("0x").size).toBe(0);
    // a PUSH4 cut off by the end of the code is not a selector
    expect(pushedSelectors("0x63a905").size).toBe(0);
  });

  it("has no duplicate names, and no two listed names share a selector", () => {
    const all = Object.values(POWER_SIGNATURES).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(all.map(selectorOf)).size).toBe(all.length);
  });

  it("finds a listed function only when its selector is pushed", () => {
    const pushed = pushedSelectors("0x63" + selectorOf("pause()") + "63" + selectorOf("transfer(address,uint256)"));
    expect(signaturesFound(pushed, POWER_SIGNATURES.pause)).toEqual(["pause()"]);
    expect(signaturesFound(pushed, POWER_SIGNATURES.mint)).toEqual([]);
  });
});

describe("the probe's code", () => {
  it("is the code its hash names", () => {
    expect("0x" + createHash("sha256").update(Buffer.from(TRADE_PROBE_CODE.slice(2), "hex")).digest("hex")).toBe(TRADE_PROBE_SHA256);
  });
});

describe("revert text", () => {
  it("decodes Error(string), panics and anything else", () => {
    const err =
      "0x08c379a0" + "20".padStart(64, "0") + "16".padStart(64, "0") + Buffer.from("selling is not allowed").toString("hex").padEnd(64, "0");
    expect(revertText(err)).toBe("selling is not allowed");
    expect(revertText("0x")).toBe("no reason given");
    expect(revertText("0x4e487b71" + "12".padStart(64, "0"))).toBe("the token's code stopped on a division by zero");
    expect(revertText("0x4e487b71" + "11".padStart(64, "0"))).toBe("the token's code stopped on a number went out of range");
    expect(revertText("0xdeadbeef00")).toBe("error 0xdeadbeef");
  });
});

describe("general check on recorded tokens", () => {
  it("is a pure function of the capture", () => {
    const c = load("pit");
    const a = buildGeneral(c);
    const b = buildGeneral(clone(c));
    expect(a).toEqual(b);
    expect(a.digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(buildGeneral({ ...c, capturedAt: c.capturedAt + 100 }).digest).toBe(a.digest);
    const other = clone(c);
    other.basics.owner = "0x00000000000000000000000000000000000000aa";
    expect(buildGeneral(other).digest).not.toBe(a.digest);
  });

  it("every report has the same sixteen questions, with a scope each and no score", () => {
    for (const n of ["cake", "pit", "floki", "usdc", "safemoon", "egc", "nopool"]) {
      const r = buildGeneral(load(n));
      expect(r.schema).toBe("caliper-general/1");
      expect(r.observations.map((o) => o.id)).toEqual([
        "identity.upgradeable",
        "identity.owner",
        "powers.mint",
        "powers.pause",
        "powers.trading_switch",
        "powers.blocklist",
        "powers.fee_change",
        "powers.limits",
        "trading.pool",
        "trading.buy",
        "trading.buy_loss",
        "trading.transfer",
        "trading.sell",
        "trading.sell_loss",
        "liquidity.burned",
        "liquidity.locker",
      ]);
      for (const o of r.observations) {
        expect(o.scope.length).toBeGreaterThan(20);
        expect(o.detail.length).toBeGreaterThan(10);
        expect(["onchain", "simulated"]).toContain(o.method);
      }
      expect(r.notChecked.length).toBeGreaterThan(4);
      // Caliper's own words (not the token's name): observations, never a verdict
      const text = [...r.observations.flatMap((o) => [o.question, o.detail.replace(/: .*$/, ""), o.scope]), ...r.notChecked].join(" ").toLowerCase();
      for (const w of ["score", "safe", "scam", "honeypot", "rug", "audited", "proved", "verified", "trust"]) expect(text).not.toMatch(new RegExp(`\\b${w}\\b`));
    }
  });

  it("Cake: an owner, a mint function, a clean trade", () => {
    const o = byId(load("cake"));
    expect(o["identity.owner"]!.answer).toBe("yes");
    expect(o["powers.mint"]!.answer).toBe("yes");
    expect(o["powers.mint"]!.params.names).toContain("mint(address,uint256)");
    expect(o["powers.blocklist"]!.answer).toBe("no");
    for (const id of ["trading.buy", "trading.transfer", "trading.sell"]) expect(o[id]!.answer).toBe("yes");
    for (const id of ["trading.buy_loss", "trading.sell_loss"]) expect(o[id]!.answer).toBe("no");
    expect(o["trading.buy"]!.method).toBe("simulated");
    expect(o["powers.mint"]!.method).toBe("onchain");
  });

  it("PIT: a 4% tax shows on the buy, the transfer and the sell", () => {
    const c = load("pit");
    const o = byId(c);
    expect(o["identity.owner"]!.code).toBe("renounced");
    expect(o["powers.fee_change"]!.answer).toBe("yes");
    for (const id of ["trading.buy_loss", "trading.sell_loss"]) {
      expect(o[id]!.answer).toBe("yes");
      expect(o[id]!.look).toBe(true);
      const bps = Number((o[id]!.values.find((v) => v.label === "Less")!.value as { value: string }).value);
      expect(bps).toBeGreaterThanOrEqual(390);
      expect(bps).toBeLessThanOrEqual(410);
    }
    expect(o["trading.transfer"]!.code).toBe("transferred_less");
    // the numbers are the probe's own, to the unit
    const r = c.probe!.outcome!;
    const quoted = o["trading.buy_loss"]!.values.find((v) => v.label === "Quoted")!.value as { amount: { raw: string } };
    expect(quoted.amount.raw).toBe(r.buyExpected);
  });

  it("FLOKI: a small tax is reported and not marked; most liquidity sits in a locker", () => {
    const o = byId(load("floki"));
    expect(o["trading.buy_loss"]!.answer).toBe("yes");
    expect(o["trading.buy_loss"]!.look).toBe(false);
    expect(o["liquidity.locker"]!.answer).toBe("partly");
    expect(o["liquidity.locker"]!.params.names).toBe("UNCX");
    expect(o["liquidity.burned"]!.look).toBe(false);
  });

  it("USDC: a proxy with an admin, and the powers are read from the code behind it", () => {
    const c = load("usdc");
    const o = byId(c);
    expect(o["identity.upgradeable"]!.answer).toBe("yes");
    expect(o["identity.upgradeable"]!.code).toBe("proxy_admin");
    expect(o["identity.upgradeable"]!.params.logic).toBe(c.proxy.implementation);
    expect(o["powers.mint"]!.answer).toBe("yes");
    // without the code behind the proxy the powers are unknown, never "no"
    const blind = clone(c);
    blind.proxy.logicCode = null;
    expect(byId(blind)["powers.mint"]!.answer).toBe("unknown");
  });

  it("SAFEMOON (first contract): nearly nothing arrives, so the sale is unknown and not 'refused'", () => {
    const o = byId(load("safemoon"));
    expect(o["trading.buy"]!.answer).toBe("yes");
    expect(o["trading.buy_loss"]!.answer).toBe("yes");
    expect(o["trading.buy_loss"]!.params.percent).toBe("99.99%");
    expect(o["trading.transfer"]!.code).toBe("too_little");
    expect(o["trading.sell"]!.answer).toBe("unknown");
    expect(o["trading.sell_loss"]!.answer).toBe("not_applicable");
  });

  it("a token whose transfer and sale revert: both are 'no', with the token's own reason", () => {
    const o = byId(load("egc"));
    expect(o["trading.buy"]!.answer).toBe("yes");
    expect(o["trading.transfer"]!.answer).toBe("no");
    expect(o["trading.transfer"]!.params.reason).toBe("the token's code stopped on a division by zero");
    expect(o["trading.sell"]!.answer).toBe("no");
    expect(o["trading.sell"]!.look).toBe(true);
    expect(o["trading.sell_loss"]!.answer).toBe("not_applicable");
  });

  it("no pool: nothing is simulated and nothing is guessed", () => {
    const c = load("nopool");
    expect(mainPair(c)).toBeNull();
    const o = byId(c);
    expect(o["trading.pool"]!.answer).toBe("no");
    for (const id of ["trading.buy", "trading.buy_loss", "trading.transfer", "trading.sell", "trading.sell_loss", "liquidity.burned", "liquidity.locker"]) {
      expect(o[id]!.answer).toBe("not_applicable");
    }
  });
});

describe("the wording tables", () => {
  it("every answer is one of the listed sentences, filled in, with a listed scope and listed labels", () => {
    for (const n of ["cake", "pit", "floki", "usdc", "safemoon", "egc", "nopool"]) {
      for (const o of buildGeneral(load(n)).observations) {
        expect(o.question).toBe(GENERAL_QUESTIONS[o.id as keyof typeof GENERAL_QUESTIONS]);
        const template = GENERAL_DETAILS[o.code as keyof typeof GENERAL_DETAILS];
        expect(template, o.code).toBeTruthy();
        expect(o.detail).toBe(fillText(template, o.params));
        // nothing the sentence names is missing, and no brace is left unfilled
        expect(o.detail).not.toMatch(/\{\w+\}/);
        for (const m of template.matchAll(/\{(\w+)\}/g)) expect(o.params[m[1]!], `${o.code}.${m[1]}`).toBeTruthy();
        expect(o.scope).toBe(GENERAL_SCOPES[o.scopeId as keyof typeof GENERAL_SCOPES]);
        for (const v of o.values) expect(GENERAL_LABELS as readonly string[]).toContain(v.label);
      }
    }
  });
});

describe("general check on changed captures", () => {
  it("a sale that pays nothing, a refused approval and a refused buy are each named", () => {
    const base = load("cake");
    const paid0 = clone(base);
    paid0.probe!.outcome!.sellReceived = "0";
    expect(byId(paid0)["trading.sell"]!.code).toBe("sold_for_nothing");
    expect(byId(paid0)["trading.sell"]!.answer).toBe("no");

    const noApprove = clone(base);
    Object.assign(noApprove.probe!.outcome!, { approveOk: false, sellOk: false, sellReceived: "0" });
    expect(byId(noApprove)["trading.sell"]!.code).toBe("approve_refused");

    const noBuy = clone(base);
    Object.assign(noBuy.probe!.outcome!, { buyOk: false, buyReceived: "0", buyError: "0x", sellAmount: "0", transferSent: "0" });
    const o = byId(noBuy);
    expect(o["trading.buy"]!.answer).toBe("no");
    expect(o["trading.buy"]!.look).toBe(true);
    for (const id of ["trading.buy_loss", "trading.transfer", "trading.sell", "trading.sell_loss"]) expect(o[id]!.answer).toBe("not_applicable");
  });

  it("a simulation the node refused is unknown, never a result", () => {
    const c = clone(load("cake"));
    c.probe = { ...c.probe!, outcome: null, failed: "the node does not allow state overrides" };
    const o = byId(c);
    for (const id of ["trading.buy", "trading.buy_loss", "trading.transfer", "trading.sell", "trading.sell_loss"]) expect(o[id]!.answer).toBe("unknown");
    expect(o["trading.pool"]!.answer).toBe("yes");
  });

  it("liquidity: all burned is yes, none burned and none locked is marked", () => {
    const c = clone(load("cake"));
    const p = mainPair(c)!;
    p.lpBurned = p.lpSupply;
    expect(byId(c)["liquidity.burned"]!.answer).toBe("yes");
    expect(byId(c)["liquidity.burned"]!.look).toBe(false);
    p.lpBurned = "0";
    for (const l of p.lpLocked) l.amount = "0";
    expect(byId(c)["liquidity.burned"]!.answer).toBe("no");
    expect(byId(c)["liquidity.burned"]!.look).toBe(true);
    expect(byId(c)["liquidity.locker"]!.answer).toBe("no");
  });

  it("owner: renounced, read failure and roles are told apart", () => {
    const c = clone(load("cake"));
    c.basics.owner = "0x0000000000000000000000000000000000000000";
    expect(byId(c)["identity.owner"]!.code).toBe("renounced");
    c.basics.owner = null;
    c.failed.owner = "HTTP request failed: timeout";
    expect(byId(c)["identity.owner"]!.answer).toBe("unknown");
    c.failed.owner = "call reverted: owner";
    expect(byId(c)["identity.owner"]!.code).toBe("no_owner_function");
  });

  it("the wrapped native coin itself: no trade of it is simulated, and none is reported as refused", () => {
    const c = clone(load("cake"));
    c.token = c.market!.wrapped;
    expect(mainPair(c)).toBeNull();
    const o = byId(c);
    expect(o["trading.pool"]!.code).toBe("is_wrapped");
    for (const id of ["trading.pool", "trading.buy", "trading.sell", "liquidity.burned"]) expect(o[id]!.answer).toBe("not_applicable");
    expect(Object.values(o).filter((x) => x.section === "trading" && x.look)).toEqual([]);
  });

  it("an exchange whose router answers other addresses is refused, not trusted", () => {
    const c = clone(load("cake"));
    c.market!.refused = "the router names another factory or wrapped coin than the ones listed";
    c.market!.pairs = [];
    c.probe = null;
    expect(byId(c)["trading.pool"]!.answer).toBe("unknown");
  });
});
