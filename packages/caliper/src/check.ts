/** Small helpers every builder uses to make checks the same way. */
import { digestOf } from "./canonical.js";
import type { Amount, Check, CheckResult, CheckSection, EvidenceMethod, Freshness, ReportSummary, SourceRef, Value } from "./types.js";

export const amount = (raw: bigint | string, asset: string, decimals: number, symbol?: string): Amount => ({
  raw: raw.toString(),
  asset: asset.toLowerCase(),
  decimals,
  ...(symbol ? { symbol } : {}),
});

export const vAmount = (a: Amount): Value => ({ kind: "amount", amount: a });
export const vInt = (value: bigint | number | string, unit?: "bps" | "seconds" | "tick" | "blocks" | "units"): Value => ({
  kind: "int",
  value: value.toString(),
  ...(unit ? { unit } : {}),
});
export const vAddress = (value: string): Value => ({ kind: "address", value: value.toLowerCase() });
export const vHash = (value: string): Value => ({ kind: "hash", value: value.toLowerCase() });
export const vBool = (value: boolean): Value => ({ kind: "bool", value });
export const vText = (value: string): Value => ({ kind: "text", value });

const rawOf = (v: Value | undefined): bigint | null => {
  if (!v) return null;
  if (v.kind === "amount") return BigInt(v.amount.raw);
  if (v.kind === "int") return BigInt(v.value);
  return null;
};

export const sameValue = (a: Value, b: Value): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "amount" && b.kind === "amount") return a.amount.raw === b.amount.raw && a.amount.asset === b.amount.asset;
  return (a as { value: unknown }).value === (b as { value: unknown }).value;
};

export interface CheckInput {
  id: string;
  section: CheckSection;
  claim: string;
  method: EvidenceMethod;
  /** Leave out to derive it: pass when expected equals observed, mismatch when both are present and differ. */
  result?: CheckResult;
  reason?: string;
  reasonCode?: string;
  expected?: Value;
  observed?: Value;
  assumptions?: string[];
  scope: string;
  freshness: Freshness;
  sources: SourceRef[];
  /** The inputs the check used, hashed into `inputsHash`. */
  inputs: unknown;
}

/**
 * Make a check. Without an explicit result, it is derived from the two values: both present and equal is a
 * pass, both present and different is a mismatch, and a missing side is `unknown` (never a pass).
 */
export function mkCheck(i: CheckInput): Check {
  let result = i.result;
  if (!result) {
    if (i.expected && i.observed) result = sameValue(i.expected, i.observed) ? "pass" : "mismatch";
    else result = "unknown";
  }
  const e = rawOf(i.expected);
  const o = rawOf(i.observed);
  const c: Check = {
    id: i.id,
    section: i.section,
    claim: i.claim,
    result,
    method: i.method,
    assumptions: i.assumptions ?? [],
    scope: i.scope,
    freshness: i.freshness,
    sources: i.sources,
    inputsHash: digestOf(i.inputs),
  };
  if (i.reason) c.reason = i.reason;
  if (i.reasonCode) c.reasonCode = i.reasonCode;
  if (i.expected) c.expected = i.expected;
  if (i.observed) c.observed = i.observed;
  if (e !== null && o !== null) c.difference = (o - e).toString();
  if (result !== "pass" && result !== "not_applicable" && !c.reason) {
    c.reason = result === "mismatch" ? "The observed value differs from the expected one." : "An input for this check could not be read.";
    c.reasonCode ??= result === "mismatch" ? "differs" : "input_missing";
  }
  return c;
}

const ORDER: Record<CheckResult, number> = { mismatch: 0, unknown: 1, pending: 2, pass: 3, not_applicable: 4 };

/** Confirmed mismatches first, then what is incomplete, then the rest. Stable within a group. */
export function sortChecks(checks: Check[]): Check[] {
  return checks
    .map((c, i) => ({ c, i }))
    .sort((a, b) => ORDER[a.c.result] - ORDER[b.c.result] || a.i - b.i)
    .map((x) => x.c);
}

export function summarize(checks: Check[]): ReportSummary {
  const count = (r: CheckResult) => checks.filter((c) => c.result === r).length;
  const first = (pred: (c: Check) => boolean) => checks.find(pred);
  const head =
    first((c) => c.result === "mismatch") ?? first((c) => c.freshness.stale && c.result !== "not_applicable") ?? first((c) => c.result === "unknown") ?? null;
  return {
    pass: count("pass"),
    mismatch: count("mismatch"),
    pending: count("pending"),
    unknown: count("unknown"),
    notApplicable: count("not_applicable"),
    headline: head
      ? {
          checkId: head.id,
          result: head.result,
          text: head.result === "mismatch" || head.result === "unknown" ? `${head.claim}: ${head.reason ?? head.result}` : (head.freshness.staleReason ?? head.claim),
        }
      : null,
  };
}
