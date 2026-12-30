#!/usr/bin/env node
/**
 * Reference builds for the code-match checks.
 *
 * Compiles the eleven deployed contracts of both sets with forge, exactly as contracts/foundry.toml says,
 * and Uniswap v4's PoolManager from contracts/lib/v4-core with Uniswap's own settings (profile `v4`),
 * into a temporary folder (the repository's own `out/` is not touched), and writes
 * packages/caliper/references.json: for each contract its runtime bytecode with the immutable slots zeroed,
 * where each immutable sits (by name, through the AST), the compiler settings and the artifact's sha256.
 *
 *   node packages/caliper/scripts/build-references.mjs            # write references.json
 *   node packages/caliper/scripts/build-references.mjs --check    # rebuild and fail if the file would change
 *
 * Artifacts are picked by their source path, never by folder name: several sources are called RuneToken.sol.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const contractsDir = resolve(arg("--contracts") ?? join(here, "../../../contracts"));
const outFile = resolve(arg("--out") ?? join(here, "../references.json"));
const check = process.argv.includes("--check");

/** build name -> [source path, contract name, forge profile (default when absent)] */
const BUILDS = {
  // Uniswap's own contract, pinned in contracts/lib/v4-core and built as Uniswap builds it (solc 0.8.26, via IR)
  "uniswap/PoolManager": ["lib/v4-core/src/PoolManager.sol", "PoolManager", "v4"],
  "set1/RuneToken": ["src/RuneToken.sol", "RuneToken"],
  "set1/RuneLaunchpad": ["src/RuneLaunchpad.sol", "RuneLaunchpad"],
  "set1/BNBenchHook": ["src/BNBenchHook.sol", "BNBenchHook"],
  "set1/FeeVault": ["src/FeeVault.sol", "FeeVault"],
  "set1/BNBenchRouter": ["src/BNBenchRouter.sol", "BNBenchRouter"],
  "shared/RuneBridge": ["src/RuneBridge.sol", "RuneBridge"],
  "set2/RuneTokenV2": ["src/v2/RuneTokenV2.sol", "RuneTokenV2"],
  "set2/RuneLaunchpadV2": ["src/v2/RuneLaunchpadV2.sol", "RuneLaunchpadV2"],
  "set2/BNBenchHookV2": ["src/v2/BNBenchHookV2.sol", "BNBenchHookV2"],
  "set2/FeeVaultV2": ["src/v2/FeeVaultV2.sol", "FeeVaultV2"],
  "set2/BNBenchRouterV2": ["src/v2/BNBenchRouterV2.sol", "BNBenchRouterV2"],
};

/** Which build each role of each set must equal. */
const ROLES = {
  "1.poolManager": "uniswap/PoolManager",
  "2.poolManager": "uniswap/PoolManager",
  "1.token": "set1/RuneToken",
  "1.launchpad": "set1/RuneLaunchpad",
  "1.hook": "set1/BNBenchHook",
  "1.feeVault": "set1/FeeVault",
  "1.router": "set1/BNBenchRouter",
  "1.bridge": "shared/RuneBridge",
  "2.token": "set2/RuneTokenV2",
  "2.launchpad": "set2/RuneLaunchpadV2",
  "2.hook": "set2/BNBenchHookV2",
  "2.feeVault": "set2/FeeVaultV2",
  "2.router": "set2/BNBenchRouterV2",
  "2.bridge": "shared/RuneBridge",
};

const tmp = mkdtempSync(join(tmpdir(), "bnbench-refs-"));
try {
  /**
   * One forge job per profile. Returns every artifact of the job and every immutable variable's AST id -> name.
   * AST ids are unique within one job only, so names and bytecode are always taken from the same job.
   */
  const compile = (profile, sources) => {
    const out = join(tmp, `out-${profile}`);
    execFileSync("forge", ["build", ...sources, "--ast", "--out", out, "--cache-path", join(tmp, `cache-${profile}`)], {
      cwd: contractsDir,
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, FOUNDRY_PROFILE: profile },
    });
    const artifacts = [];
    const names = new Map();
    const walk = (node, contract) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach((n) => walk(n, contract));
      if (node.nodeType === "ContractDefinition") contract = node.name;
      if (node.nodeType === "VariableDeclaration" && node.mutability === "immutable") names.set(String(node.id), `${contract}.${node.name}`);
      for (const k of Object.keys(node)) if (node[k] && typeof node[k] === "object") walk(node[k], contract);
    };
    const seenAst = new Set();
    for (const dir of readdirSync(out)) {
      const d = join(out, dir);
      if (!existsSync(d) || dir === "build-info") continue;
      for (const f of readdirSync(d)) {
        if (!f.endsWith(".json")) continue;
        const raw = readFileSync(join(d, f), "utf8");
        const a = JSON.parse(raw);
        artifacts.push({ raw, a });
        if (a.ast && !seenAst.has(a.ast.absolutePath)) {
          seenAst.add(a.ast.absolutePath);
          walk(a.ast, null);
        }
      }
    }
    return { artifacts, names };
  };
  const jobs = {
    // the v4 profile's `src` is the PoolManager alone: no source list is passed
    v4: compile("v4", []),
    default: compile("default", [...new Set(Object.values(BUILDS).filter(([, , p]) => !p).map(([s]) => s))]),
  };

  const builds = [];
  for (const [name, [source, contract, profile = "default"]] of Object.entries(BUILDS)) {
    const { artifacts, names } = jobs[profile];
    const hit = artifacts.filter(({ a }) => a.metadata?.settings?.compilationTarget?.[source] === contract);
    if (hit.length !== 1) throw new Error(`${name}: expected one artifact for ${source}:${contract}, found ${hit.length}`);
    const { raw, a } = hit[0];
    const code = a.deployedBytecode.object;
    if (!/^0x([0-9a-f]{2})+$/.test(code)) throw new Error(`${name}: runtime code is not plain hex (unlinked library?)`);
    const refs = a.deployedBytecode.immutableReferences ?? {};
    const immutables = {};
    const bytes = Buffer.from(code.slice(2), "hex");
    for (const [id, spots] of Object.entries(refs)) {
      const n = names.get(id);
      if (!n) throw new Error(`${name}: immutable ${id} has no name in the AST`);
      if (immutables[n]) throw new Error(`${name}: two immutables are called ${n}`);
      for (const s of spots) {
        if (s.length !== 32) throw new Error(`${name}: immutable ${n} is not 32 bytes`);
        // forge leaves the slots zeroed in the artifact; make sure, so the template never depends on that
        for (let i = s.start; i < s.start + s.length; i++) if (bytes[i] !== 0) throw new Error(`${name}: immutable slot ${n}@${s.start} is not zero in the artifact`);
      }
      immutables[n] = spots.map((s) => ({ start: s.start, length: s.length })).sort((x, y) => x.start - y.start);
    }
    // the repository's own out/ must agree with this build where it has the artifact
    const local = join(contractsDir, profile === "v4" ? "out-v4" : "out", source.split("/").pop(), `${contract}.json`);
    if (existsSync(local)) {
      const l = JSON.parse(readFileSync(local, "utf8"));
      if (l.metadata?.settings?.compilationTarget?.[source] === contract && l.deployedBytecode.object !== code) {
        throw new Error(`${name}: contracts/${profile === "v4" ? "out-v4" : "out"} holds different runtime code for ${source}; run forge build`);
      }
    }
    const st = a.metadata.settings;
    const sorted = Object.fromEntries(Object.keys(immutables).sort().map((k) => [k, immutables[k]]));
    builds.push({
      name,
      source: `contracts/${source}:${contract}`,
      ...(profile === "v4" ? { sourceCommit: execFileSync("git", ["-C", join(contractsDir, "lib/v4-core"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim() } : {}),
      compiler: a.metadata.compiler.version,
      optimizerRuns: st.optimizer?.enabled ? st.optimizer.runs : 0,
      evmVersion: st.evmVersion,
      viaIr: Boolean(st.viaIR),
      template: code,
      templateHash: "0x" + keccak256(bytes),
      immutables: sorted,
      artifactSha256: "0x" + createHash("sha256").update(
          // only what decides the code: not the remapping list or the compiler's internal ids, which differ
          // between two checkouts that build the same bytes
          JSON.stringify({ abi: a.abi, bytecode: a.bytecode.object, deployedBytecode: a.deployedBytecode.object, immutables: sorted, optimizer: st.optimizer, evmVersion: st.evmVersion, viaIR: Boolean(st.viaIR), compiler: a.metadata.compiler.version }),
        ).digest("hex"),
    });
    void raw;
  }

  const body = JSON.stringify({ schema: "caliper-references/1", builds, roles: ROLES }, null, 2) + "\n";
  if (check) {
    const now = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
    if (now !== body) {
      console.error("references.json is not what the current sources build to");
      process.exit(1);
    }
    console.log(`references.json matches (${builds.length} builds)`);
  } else {
    writeFileSync(outFile, body);
    console.log(`wrote ${outFile}: ${builds.length} builds`);
    for (const b of builds) console.log(`  ${b.name}  ${b.templateHash}  ${(b.template.length - 2) / 2} bytes  ${Object.keys(b.immutables).length} immutables`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// keccak-256 without a dependency, so the script runs from any folder with plain node
function keccak256(buf) {
  const RC = [1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  const M = (1n << 64n) - 1n;
  const rol = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M);
  const rate = 136;
  const padded = Buffer.alloc(Math.ceil((buf.length + 1) / rate) * rate);
  buf.copy(padded);
  padded[buf.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] ^= padded.readBigUInt64LE(off + i * 8);
    for (let r = 0; r < 24; r++) {
      const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5] ^ rol(c[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
      }
      const b = new Array(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + ((2 * x + 3 * y) % 5) * 5] = rol(s[x + 5 * y], ROT[x + 5 * y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & M & b[((x + 2) % 5) + 5 * y]);
      s[0] ^= RC[r];
    }
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(s[i], i * 8);
  return out.toString("hex");
}
