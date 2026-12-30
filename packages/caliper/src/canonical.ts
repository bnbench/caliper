/**
 * Deterministic JSON and digests. The same inputs always give the same bytes, so a report can be rebuilt
 * from its captured inputs and compared byte for byte.
 *
 * A digest names what was hashed. It says nothing about whether those inputs are true.
 */
import { sha256, stringToBytes } from "viem";

/** JSON with object keys sorted, no whitespace, bigints as decimal strings, undefined dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/** sha256 of the canonical JSON, 0x-prefixed. */
export function digestOf(value: unknown): string {
  return sha256(stringToBytes(canonicalJson(value)));
}

/** Pretty canonical JSON for files a person may open: sorted keys, two-space indent, trailing newline. */
export function canonicalPretty(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + "\n";
}
