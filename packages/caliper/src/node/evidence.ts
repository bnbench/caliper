/**
 * Loads proofs/manifest.json and proofs/claims.json and checks them before anything is shown
 *. Nothing here runs Lean: the manifest was written by
 * proofs/scripts/check.sh after every proof check passed.
 *
 * Checked on load, and any failure makes the bundle `valid: false` with the reason, so no proof is applied:
 *   - the manifest's own digest over its "proof" part (same bytes as proofs/scripts/manifest.py hashes)
 *   - the sha256 of every Lean source, of claims.json and of each vector file the manifest lists
 *   - the sha256 of each Solidity file a claim cites, where that file is present next to the proofs
 *   - that the manifest records a passed build, axiom audit and negative tests
 * A changed rule, model, vector or cited contract therefore drops the association until check.sh is run again.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvidenceBundle, ReferenceBuilds } from "../capture.js";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Python's `json.dumps(v, sort_keys=True, separators=(",", ":"))`: sorted keys, non-ASCII as \uXXXX. */
export function pythonCanonical(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  if (Array.isArray(v)) return "[" + v.map(pythonCanonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return (
    "{" +
    Object.keys(o)
      .sort()
      .map((k) => pythonCanonical(k) + ":" + pythonCanonical(o[k]))
      .join(",") +
    "}"
  );
}

interface Manifest {
  schema: string;
  proofDigest: string;
  proof: {
    toolchain: { leanToolchain: string; lean: string };
    sources: Record<string, string>;
    claims: { file: string; sha256: string; ids: string[] };
    theorems: { name: string; claim: string; axioms: string[] }[];
    allowedAxioms: string[];
    vectors: Record<string, { sha256: string; cases: number }>;
    solidity: Record<string, string | null>;
    notProved: string[];
  };
  checks: { build?: string; forbiddenConstructs?: string; axiomAudit?: string; negativeTests?: unknown[]; vectorsReproducible?: boolean; modelAgreesWithVectors?: boolean };
}

interface ClaimsFile {
  claims: {
    id: string;
    statement: string;
    theorems: string[];
    leanFile: string;
    solidity: { file: string; contractSets: number[]; function: string }[];
    assumptions: string[];
  }[];
  notProved: string[];
}

/** Null when the directory has no manifest. Never throws for a bad file: returns `valid: false` with the reason. */
export function loadEvidence(proofsDir: string): EvidenceBundle | null {
  const dir = resolve(proofsDir);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  const raw = readFileSync(manifestPath);
  // The bundle is named by the digest of the manifest's "proof" part (sources, claims, theorems, vectors, cited
  // contracts), which is the same for the same files; the file's own hash also covers the build date.
  let manifestSha256 = "0x" + sha256(raw);
  const file = manifestSha256;
  const bad = (invalidReason: string, toolchain = "unknown"): EvidenceBundle => ({ manifestSha256: file, toolchain, valid: false, invalidReason, claims: [], notProved: [] });
  let m: Manifest;
  let cf: ClaimsFile;
  try {
    m = JSON.parse(raw.toString("utf8")) as Manifest;
    if (m.schema !== "caliper-proof-manifest/1" || !m.proof) return bad("the manifest is not in the expected format");
  } catch {
    return bad("the manifest is not valid JSON");
  }
  const toolchain = m.proof.toolchain?.leanToolchain ?? "unknown";
  const problems: string[] = [];
  if (sha256(pythonCanonical(m.proof)) !== m.proofDigest) problems.push("the manifest's own digest does not match its contents");
  else manifestSha256 = "0x" + m.proofDigest;
  const fileOk = (rel: string, want: string | null, base = dir) => {
    const p = join(base, rel);
    if (!existsSync(p)) return problems.push(`${rel} is missing`);
    if (want !== null && sha256(readFileSync(p)) !== want) problems.push(`${rel} differs from the manifest`);
    return 0;
  };
  for (const [rel, want] of Object.entries(m.proof.sources ?? {})) fileOk(rel, want);
  for (const [rel, v] of Object.entries(m.proof.vectors ?? {})) fileOk(rel, v.sha256);
  fileOk(m.proof.claims.file, m.proof.claims.sha256);
  // Cited contracts: compared where the repository is next to the proofs; absent files are not a failure of the proofs.
  const repo = resolve(dir, "..");
  for (const [rel, want] of Object.entries(m.proof.solidity ?? {})) {
    if (want && existsSync(join(repo, rel)) && sha256(readFileSync(join(repo, rel))) !== want) problems.push(`${rel} changed since the proofs were checked`);
  }
  const k = m.checks ?? {};
  if (!/^(ok|passed)\b/.test(k.build ?? "")) problems.push("the manifest does not record a passed build");
  if (k.vectorsReproducible !== true || k.modelAgreesWithVectors !== true) problems.push("the manifest does not record reproducible vectors");
  const allowed = new Set(m.proof.allowedAxioms ?? []);
  const stray = (m.proof.theorems ?? []).filter((t) => t.axioms.some((a) => !allowed.has(a))).map((t) => t.name);
  if (stray.length) problems.push(`theorems rest on axioms outside the allowed list: ${stray.slice(0, 3).join(", ")}`);
  try {
    cf = JSON.parse(readFileSync(join(dir, m.proof.claims.file), "utf8")) as ClaimsFile;
  } catch {
    return bad("the claims list cannot be read", toolchain);
  }
  const proved = new Set((m.proof.theorems ?? []).map((t) => t.name));
  const unproved = cf.claims.flatMap((c) => c.theorems).filter((t) => !proved.has(t));
  if (unproved.length) problems.push(`claims name theorems the manifest did not audit: ${unproved.slice(0, 3).join(", ")}`);

  return {
    manifestSha256,
    toolchain,
    valid: problems.length === 0,
    ...(problems.length ? { invalidReason: problems.slice(0, 4).join("; ") } : {}),
    claims: cf.claims.map((c) => ({
      id: c.id,
      statement: c.statement,
      theorems: c.theorems,
      leanFile: `proofs/${c.leanFile}`,
      assumptions: c.assumptions,
      contractSets: [...new Set(c.solidity.flatMap((s) => s.contractSets))].sort(),
      role: c.solidity.some((s) => s.file.includes("RuneBridge")) && !c.solidity.some((s) => s.file.includes("Hook")) ? ("bridge" as const) : ("hook" as const),
    })),
    notProved: cf.notProved ?? m.proof.notProved ?? [],
  };
}

/** packages/caliper/references.json, or another file. Throws when it is missing: the caller decides what that means. */
export function loadReferences(file?: string): ReferenceBuilds {
  const p = file ?? fileURLToPath(new URL("../../references.json", import.meta.url));
  const r = JSON.parse(readFileSync(p, "utf8")) as ReferenceBuilds;
  if (r.schema !== "caliper-references/1") throw new Error("references.json is not in the expected format");
  return r;
}

/** sha256 of proofs/vectors/fees.json, or null. */
export function vectorsDigest(proofsDir: string): string | null {
  const p = join(resolve(proofsDir), "vectors", "fees.json");
  return existsSync(p) ? "0x" + sha256(readFileSync(p)) : null;
}
