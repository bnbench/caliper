/**
 * The answer for a token that is not a BNBench launch on this network ("Unsupported contract" with a
 * reason).
 *
 * Caliper checks a coin against the rules of the contracts that made it. For a token made by
 * anything else there are no rules here to check it against, so no check is run and nothing passes. What
 * any BEP-20 token answers is shown as plain observations at one block. None of them says the token is
 * safe, and a call that fails or a slot that is empty proves nothing about what the token can do.
 */
import type { NetworkInfo, UnsupportedReport } from "./types.js";

const REASONS: Record<UnsupportedReport["reasonCode"], string> = {
  bad_address: "That is not a contract address.",
  wrong_chain: "This network is not one Caliper covers.",
  not_a_contract: "There is no contract at this address on this network.",
  not_bnbench_launch:
    "This token was not created by a BNBench launchpad on this network. Caliper checks a coin against the rules of the BNBench contracts that made it; it has no rules for other tokens, so nothing was checked against launch terms.",
  flap_coin:
    "This coin was launched on Flap through BNBench. Its supply, curve, tax and liquidity follow Flap's contracts, which Caliper does not cover; nothing was checked against launch terms.",
  cas20_set_coin:
    "This coin is a CAS20 token. Its roles and rules are read by the CAS20 check; the fee and pool checks of Caliper do not cover this contract set yet.",
};

export function buildUnsupported(p: {
  network: NetworkInfo;
  token: string;
  reasonCode: UnsupportedReport["reasonCode"];
  basics: UnsupportedReport["basics"];
  seeAlso?: UnsupportedReport["seeAlso"];
  generatedAt: number;
}): UnsupportedReport {
  const token = p.token.toLowerCase();
  const seeAlso = p.seeAlso ?? defaultSeeAlso(p.reasonCode, token);
  return {
    schema: "caliper-unsupported/1",
    network: p.network,
    token,
    reasonCode: p.reasonCode,
    reason: REASONS[p.reasonCode],
    // an address without code has nothing to observe
    basics: p.reasonCode === "bad_address" || p.reasonCode === "wrong_chain" ? null : p.basics,
    seeAlso,
    generatedAt: p.generatedAt,
  };
}

/** Other BNBench pages that do cover the token. The CAS20 check reads every CAS20 coin on the chain. */
function defaultSeeAlso(code: UnsupportedReport["reasonCode"], token: string): UnsupportedReport["seeAlso"] {
  if (code === "cas20_set_coin") return [{ label: "CAS20 check", path: `/cas20/${token}` }, { label: "Coin page", path: `/coin/${token}` }];
  if (code === "flap_coin") return [{ label: "Coin page", path: `/coin/${token}` }];
  return [];
}

/**
 * From the basics alone: `not_a_contract` when the address has no code, else `not_bnbench_launch`.
 * The caller decides `flap_coin` and `cas20_set_coin` from its own index before asking the chain.
 */
export function unsupportedReason(basics: UnsupportedReport["basics"]): "not_a_contract" | "not_bnbench_launch" {
  return basics && basics.codeHash === null ? "not_a_contract" : "not_bnbench_launch";
}
