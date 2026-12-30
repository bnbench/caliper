/**
 * The "Model proved" section.
 *
 * A Lean theorem is about a model of a rule. It is applied to a coin only when (a) the manifest's digests
 * matched its files, and (b) the coin's own hook (or the bridge, for unit claims) has runtime code equal to
 * the reference build the model was written against. Otherwise the proof is shown as existing but not
 * applied. No prover runs here: the manifest was made offline by proofs/scripts/check.sh.
 *
 * What stays unproved is said in every check's scope: that the deployed bytecode computes the same function
 * as the Lean model is tested on shared vectors and against real trades, not proved.
 */
import type { CoinCapture } from "./capture.js";
import { mkCheck } from "./check.js";
import type { Check, ContractIdentity, ContractSetId, Freshness, ProofClaim } from "./types.js";

export interface ProofSection {
  proofs: { manifestSha256: string | null; toolchain: string | null; claims: ProofClaim[] };
  checks: Check[];
}

const SCOPE =
  "A property of a model of the rule, checked by Lean under the listed assumptions. That the deployed contract computes the same function as the model is tested on shared vectors and on real trades, not proved. Swap pricing inside the PoolManager, token behaviour, fiat value and Bitcoin custody are outside it.";

export function buildProofSection(c: CoinCapture, contracts: ContractIdentity[], set: ContractSetId, freshness: Freshness): ProofSection {
  const ev = c.evidence;
  if (!ev) {
    return {
      proofs: { manifestSha256: null, toolchain: null, claims: [] },
      checks: [
        mkCheck({
          id: "proof.manifest",
          section: "proofs",
          claim: "A checked proof manifest is available for this coin's rules",
          method: "model_proved",
          result: "unknown",
          reason: "No proof manifest was found on this server.",
          reasonCode: "manifest_missing",
          scope: SCOPE,
          freshness,
          sources: [],
          inputs: { manifest: null },
        }),
      ],
    };
  }
  const matchOf = (role: "hook" | "bridge") => contracts.find((x) => x.role === role)?.match ?? "not_read";
  const claims: ProofClaim[] = [];
  const checks: Check[] = [];
  checks.push(
    mkCheck({
      id: "proof.manifest",
      section: "proofs",
      claim: "The proof manifest's digests match the proof files it lists",
      method: "model_proved",
      result: ev.valid ? "pass" : "mismatch",
      reason: ev.valid ? undefined : `The manifest does not match its files: ${ev.invalidReason ?? "a digest differs"}. No proof is applied.`,
      reasonCode: ev.valid ? undefined : "manifest_invalid",
      scope: "The manifest lists a sha256 for every Lean source, the claims list and the vector files. A matching digest says the files are the ones the manifest was made from; it does not check the proofs again.",
      freshness,
      sources: [{ kind: "artifact", path: "proofs/manifest.json", sha256: ev.manifestSha256 }],
      inputs: { manifestSha256: ev.manifestSha256, valid: ev.valid },
    }),
  );
  for (const claim of ev.claims) {
    if (!claim.contractSets.includes(set)) continue;
    const match = matchOf(claim.role);
    const association: ProofClaim["association"] = !ev.valid ? "manifest_invalid" : match === "match" ? "applies" : "code_unmatched";
    claims.push({ id: claim.id, statement: claim.statement, theorems: claim.theorems, assumptions: claim.assumptions, association });
    const who = claim.role === "hook" ? "hook" : "bridge";
    checks.push(
      mkCheck({
        id: `proof.${claim.id}`,
        section: "proofs",
        claim: claim.statement,
        method: "model_proved",
        result: association === "applies" ? "pass" : "unknown",
        reason:
          association === "applies"
            ? undefined
            : association === "manifest_invalid"
              ? "The proof manifest does not match its files, so no proof is applied."
              : `A proof of this exists for the model, but this coin's ${who} code was not matched to the build the model was written against (${match.replace("_", " ")}), so it is not applied here.`,
        reasonCode: association === "applies" ? undefined : association,
        assumptions: claim.assumptions,
        scope: SCOPE,
        freshness,
        sources: claim.theorems.map((t) => ({ kind: "theorem" as const, claimId: claim.id, theorem: t, file: claim.leanFile, manifestSha256: ev.manifestSha256 })),
        inputs: { claim: claim.id, theorems: claim.theorems, manifestSha256: ev.manifestSha256, codeMatch: match, set },
      }),
    );
  }
  return { proofs: { manifestSha256: ev.manifestSha256, toolchain: ev.toolchain, claims }, checks };
}
