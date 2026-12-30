/** The rules a report was checked against, and what backs them (GET /v1/caliper/rules/:rulesetId). */
import type { EvidenceBundle } from "./capture.js";
import { BPS, MAX_CREATOR_FEE_BPS, MAX_REFERRAL_SHARE_BPS, MAX_SNIPER_DURATION, MAX_SNIPER_FEE_BPS, PROTOCOL_FEE_BPS, RULESETS, SITTER_FULL_AFTER, SNIPER_PROTOCOL_DIVISOR } from "./rules.js";
import type { ContractSetId, ProofClaim, RulesetInfo } from "./types.js";

const RULES: Record<ContractSetId, RulesetInfo["rules"]> = {
  1: [
    { id: "rate", text: "A trade pays the creator's rate fixed at launch plus 0.25% for the protocol, plus the surcharge on a buy inside the anti-sniper window.", solidity: "BNBenchHook._feeBps" },
    { id: "surcharge", text: "The surcharge starts at the pool's rate when it opens and falls in a straight line to zero at the end of its window; sells and the launchpad's own buy at launch pay none.", solidity: "BNBenchHook._feeBps" },
    { id: "fee", text: "The fee is charged in BTCB on the side of the trade that is BTCB, rounded up: a share of what a buyer pays, or added on top when the buyer names the coins.", solidity: "BNBenchHook.beforeSwap, BNBenchHook._afterFee" },
    { id: "split", text: "The protocol's part is the fee times (25 bps plus a quarter of the surcharge) over the total rate, rounded down; the rest is the creator's, or buys the coin back on a buyback pool.", solidity: "BNBenchHook._protocolPart, BNBenchHook._collect" },
  ],
  2: [
    { id: "rate", text: "A trade pays the creator's rate fixed at launch (less any seat-time discount on a sell) plus 0.25% for the protocol, plus the surcharge on a buy inside the anti-sniper window.", solidity: "BNBenchHookV2._rates" },
    { id: "surcharge", text: "The surcharge starts at the pool's rate when it opens and falls in a straight line to zero at the end of its window; sells and the launchpad's own buy at launch pay none.", solidity: "BNBenchHookV2._rates" },
    { id: "sitter", text: "A seller named by a trusted router, whose wallet holds the coins sold, has the creator's rate lowered in proportion to seat time, up to the pool's discount after 30 days. The protocol's rate is not lowered.", solidity: "BNBenchHookV2._sitterWaiver" },
    { id: "fee", text: "The fee is charged in the pool's quote token on the quote side of the trade, rounded up.", solidity: "BNBenchHookV2.beforeSwap, BNBenchHookV2._afterFee" },
    { id: "split", text: "The protocol's part is the fee times (25 bps plus a quarter of the surcharge) over the total rate, rounded down. Of the rest, the pool's buyback share (rounded down) buys the coin back and the remainder is the creator's.", solidity: "BNBenchHookV2._collect" },
    { id: "referral", text: "A named referrer receives the referrers' share of the protocol's part, rounded down, out of the protocol's part. The creator's part and the buyback are untouched.", solidity: "BNBenchHookV2._collect" },
  ],
};

export function rulesetInfo(rulesetId: string, evidence: EvidenceBundle | null, vectorsSha256: string | null): RulesetInfo | null {
  const set = (Object.entries(RULESETS).find(([, id]) => id === rulesetId)?.[0] ?? null) as "1" | "2" | null;
  if (!set) return null;
  const contractSet = Number(set) as ContractSetId;
  const ok = Boolean(evidence?.valid);
  // Here a claim is listed against the ruleset, not against a coin: whether it applies to a coin depends on that coin's code match.
  const claims: ProofClaim[] = ok
    ? evidence!.claims.filter((c) => c.contractSets.includes(contractSet)).map((c) => ({ id: c.id, statement: c.statement, theorems: c.theorems, assumptions: c.assumptions, association: "applies" as const }))
    : [];
  return {
    rulesetId,
    contractSet,
    constants: {
      BPS: BPS.toString(),
      PROTOCOL_FEE_BPS: PROTOCOL_FEE_BPS.toString(),
      MAX_CREATOR_FEE_BPS: MAX_CREATOR_FEE_BPS.toString(),
      MAX_SNIPER_FEE_BPS: MAX_SNIPER_FEE_BPS.toString(),
      MAX_SNIPER_DURATION_SECONDS: MAX_SNIPER_DURATION.toString(),
      SNIPER_PROTOCOL_DIVISOR: SNIPER_PROTOCOL_DIVISOR.toString(),
      ...(contractSet === 2 ? { MAX_REFERRAL_SHARE_BPS: MAX_REFERRAL_SHARE_BPS.toString(), SITTER_FULL_AFTER_SECONDS: SITTER_FULL_AFTER.toString() } : {}),
      TOKEN_DECIMALS: "18",
      RUNE_DIVISIBILITY: "6",
      UNIT_SCALE: (10n ** 12n).toString(),
    },
    rules: RULES[contractSet],
    claims,
    manifestSha256: evidence?.manifestSha256 ?? null,
    toolchain: evidence?.toolchain ?? null,
    notProved: evidence?.notProved ?? ["No proof manifest is loaded: nothing here is shown as proved."],
    vectorsSha256,
  };
}
