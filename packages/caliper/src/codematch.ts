/**
 * Code match: is the program at an address the program this repository
 * builds?
 *
 * Runtime code is compared byte for byte with a reference build. The only bytes that may differ are the
 * immutable slots the compiler reports, and each of those is compared with a value computed here from
 * public inputs (the deployment registry, the launch log, the chain id). Nothing is wildcarded: a slot whose
 * value cannot be derived is reported as "observed", with what it holds, and is never called matched.
 *
 * Reference builds use `bytecode_hash = "none"` (contracts/foundry.toml), so there is no metadata tail to skip.
 */
import { encodeAbiParameters, keccak256, pad, stringToBytes, stringToHex, toHex, type Hex } from "viem";
import type { ReferenceBuild, SetAddresses } from "./capture.js";

export type ImmutableStatus = "matched" | "observed" | "mismatch" | "inconsistent";

export interface ImmutableResult {
  name: string;
  /** The 32-byte word expected, or null when it cannot be derived from public inputs. */
  expected: string | null;
  /** The word found in the code (the first occurrence). */
  observed: string;
  /** `inconsistent`: the compiler writes one value into every slot of an immutable; these slots differ. */
  status: ImmutableStatus;
}

export interface CodeMatch {
  match: "match" | "mismatch";
  /** First byte that differs outside the immutable slots; null when none. */
  firstDiffOffset: number | null;
  /** Why it is a mismatch, in plain words; null on a match. */
  reason: string | null;
  codeHash: string;
  immutables: ImmutableResult[];
}

const hexToBytes = (h: string): Uint8Array => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new Error("not hex");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const wordAt = (b: Uint8Array, start: number): string => toHex(b.slice(start, start + 32));

/**
 * Compare deployed runtime code with a reference build.
 * `expected` maps an immutable's name (`RuneToken.launchpad`) to its 32-byte word, or to null when the value
 * cannot be derived from public inputs. Every immutable of the build must have an entry.
 */
export function matchCode(code: string, build: ReferenceBuild, expected: Record<string, string | null>): CodeMatch {
  const got = hexToBytes(code);
  const ref = hexToBytes(build.template);
  const codeHash = keccak256(got);
  const immutables: ImmutableResult[] = [];
  if (got.length === 0) return { match: "mismatch", firstDiffOffset: 0, reason: "The address has no code.", codeHash, immutables };

  const masked = new Uint8Array(Math.max(got.length, ref.length));
  for (const spots of Object.values(build.immutables)) for (const s of spots) masked.fill(1, s.start, s.start + s.length);

  let firstDiffOffset: number | null = null;
  const n = Math.min(got.length, ref.length);
  for (let i = 0; i < n; i++) {
    if (masked[i]) continue;
    if (got[i] !== ref[i]) {
      firstDiffOffset = i;
      break;
    }
  }
  if (firstDiffOffset === null && got.length !== ref.length) firstDiffOffset = n;
  if (firstDiffOffset !== null) {
    return {
      match: "mismatch",
      firstDiffOffset,
      reason:
        got.length !== ref.length && firstDiffOffset === n
          ? `The code is ${got.length} bytes long; the reference build is ${ref.length}.`
          : `The code differs from the reference build at byte ${firstDiffOffset}.`,
      codeHash,
      immutables,
    };
  }

  let bad: ImmutableResult | null = null;
  for (const [name, spots] of Object.entries(build.immutables)) {
    if (!(name in expected)) throw new Error(`no expected value given for immutable ${name}`);
    const want = expected[name] ?? null;
    const words = spots.map((s) => wordAt(got, s.start));
    const observed = words[0]!;
    let status: ImmutableStatus;
    if (words.some((w) => w !== observed)) status = "inconsistent";
    else if (want === null) status = "observed";
    else status = observed === want.toLowerCase() ? "matched" : "mismatch";
    const r = { name, expected: want === null ? null : want.toLowerCase(), observed, status };
    immutables.push(r);
    if ((status === "mismatch" || status === "inconsistent") && !bad) bad = r;
  }
  if (bad) {
    return {
      match: "mismatch",
      firstDiffOffset: build.immutables[bad.name]![0]!.start,
      reason:
        bad.status === "inconsistent"
          ? `The fixed value ${bad.name} is not the same everywhere in the code.`
          : `The fixed value ${bad.name} is ${bad.observed}; ${bad.expected} was expected.`,
      codeHash,
      immutables,
    };
  }
  return { match: "match", firstDiffOffset: null, reason: null, codeHash, immutables };
}

// -------------------------------------------------------------------------------------------------
// Expected immutable values
// -------------------------------------------------------------------------------------------------

export const addressWord = (a: string): string => pad(a.toLowerCase() as Hex, { size: 32 });
export const uintWord = (n: bigint | number): string => pad(toHex(BigInt(n)), { size: 32 });

/** OpenZeppelin v5 `ShortStrings.toShortStringWithFallback`: under 32 bytes the string itself with its length in the last byte, else a sentinel. */
export function shortStringWord(s: string): string {
  const b = stringToBytes(s);
  if (b.length > 31) return uintWord(0xffn);
  return toHex(BigInt(pad(toHex(b), { size: 32, dir: "right" })) | BigInt(b.length), { size: 32 });
}

const EIP712_TYPE_HASH = keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));

/** The seven immutables OpenZeppelin v5 `EIP712` writes in its constructor. */
export function eip712Immutables(p: { name: string; version: string; chainId: number; self: string }): Record<string, string> {
  const hashedName = keccak256(stringToHex(p.name));
  const hashedVersion = keccak256(stringToHex(p.version));
  const separator = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [EIP712_TYPE_HASH, hashedName, hashedVersion, BigInt(p.chainId), p.self as Hex],
    ),
  );
  return {
    "EIP712._cachedDomainSeparator": separator,
    "EIP712._cachedChainId": uintWord(p.chainId),
    "EIP712._cachedThis": addressWord(p.self),
    "EIP712._hashedName": hashedName,
    "EIP712._hashedVersion": hashedVersion,
    "EIP712._name": shortStringWord(p.name),
    "EIP712._version": shortStringWord(p.version),
  };
}

/**
 * Contracts of other projects that BNBench's routers are built against, where this repository names them
 * (their public addresses, verified on chain). Other networks: not listed, so those slots stay "observed".
 */
export const EXTERNAL: Record<number, { wbnb: string; pancakeRouter: string }> = {
  56: { wbnb: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", pancakeRouter: "0x1b81d678ffb9c0263b24a97847620c99d213eb14" },
};

export type CodeRole = "token" | "launchpad" | "hook" | "feeVault" | "router" | "bridge" | "poolManager";

/**
 * What each immutable of a role's contract must hold, from the deployment registry and the coin's name.
 * null: not derivable from public inputs (who deployed the first hook; PancakeSwap's router and WBNB on a
 * network where this repository does not name them). Those slots are reported as observed.
 */
export function expectedImmutables(role: CodeRole, set: SetAddresses, chainId: number, token?: { address: string; name: string }): Record<string, string | null> {
  const s = set.contractSet;
  switch (role) {
    case "token": {
      if (!token) throw new Error("token name and address are needed");
      const c = s === 1 ? "RuneToken" : "RuneTokenV2";
      // ERC20Permit(name) -> EIP712(name, "1")
      return { ...eip712Immutables({ name: token.name, version: "1", chainId, self: token.address }), [`${c}.launchpad`]: addressWord(set.launchpad) };
    }
    case "launchpad":
      return s === 1
        ? {
            ...eip712Immutables({ name: "BNBench Launchpad", version: "3", chainId, self: set.launchpad }),
            "RuneLaunchpad.btcb": addressWord(set.btcb),
            "RuneLaunchpad.poolManager": addressWord(set.poolManager),
            "RuneLaunchpad.hook": addressWord(set.hook),
            "RuneLaunchpad.feeVault": addressWord(set.feeVault),
          }
        : {
            ...eip712Immutables({ name: "BNBench Launchpad", version: "4", chainId, self: set.launchpad }),
            "RuneLaunchpadV2.poolManager": addressWord(set.poolManager),
            "RuneLaunchpadV2.hook": addressWord(set.hook),
          };
    case "hook":
      return s === 1
        ? {
            "BNBenchHook.poolManager": addressWord(set.poolManager),
            "BNBenchHook.btcb": addressWord(set.btcb),
            "BNBenchHook.feeVault": addressWord(set.feeVault),
            "BNBenchHook.deployer": null,
          }
        : { "BNBenchHookV2.poolManager": addressWord(set.poolManager), "BNBenchHookV2.feeVault": addressWord(set.feeVault) };
    case "feeVault":
      return s === 1 ? { "FeeVault.btcb": addressWord(set.btcb) } : {};
    case "router": {
      const c = s === 1 ? "BNBenchRouter" : "BNBenchRouterV2";
      return {
        [`${c}.poolManager`]: addressWord(set.poolManager),
        [`${c}.btcb`]: addressWord(set.btcb),
        [`${c}.launchpad`]: addressWord(set.launchpad),
        [`${c}.pancakeRouter`]: EXTERNAL[chainId] ? addressWord(EXTERNAL[chainId].pancakeRouter) : null,
        [`${c}.wbnb`]: EXTERNAL[chainId] ? addressWord(EXTERNAL[chainId].wbnb) : null,
      };
    }
    case "poolManager":
      // Uniswap's NoDelegateCall keeps the contract's own address to refuse delegate calls
      return { "NoDelegateCall.original": addressWord(set.poolManager) };
    case "bridge":
      return {};
  }
}
