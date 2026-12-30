/**
 * Launch and pool checks: did this coin launch with the supply, pool and fees
 * shown on its page, is the code at its addresses the code in this repository, and who can still change what.
 *
 * Pure: everything is read from one `CoinCapture`. Three kinds of evidence are kept apart in every check:
 *   - the launch transaction's own logs (receipt at a named block; stable for good unless the chain reorganises),
 *   - contract reads at the capture's head block ("today"),
 *   - what BNBench's index shows on the coin's page (the claim under test, never the evidence).
 *
 * In "page versus chain" checks `expected` is what the page shows and `observed` is what the chain says.
 * A read that failed or a log that is absent makes a check `unknown`; it never makes one pass, and it is
 * never read as "no such power" or "zero".
 */
import { decodeEventLog, keccak256, type Abi, type Hex } from "viem";
import {
  bnbenchHookAbi,
  bnbenchHookV2Abi,
  feeVaultAbi,
  feeVaultV2Abi,
  runeLaunchpadAbi,
  runeLaunchpadV2Abi,
} from "./abis.js";
import { erc20Events, poolManagerEvents, ZERO } from "./abi.js";
import type { CodeCapture, CoinCapture, RawLog } from "./capture.js";
import { amount, mkCheck, vAddress, vAmount, vHash, vInt, vText, type CheckInput } from "./check.js";
import { expectedImmutables, matchCode, type CodeMatch, type CodeRole } from "./codematch.js";
import { poolIdOf } from "./poolid.js";
import { buildPowers } from "./powers.js";
import { getSqrtPriceAtTick, maxUsableTick } from "./tickmath.js";
import type { BscCheckpoint, Check, CoinIdentity, ContractIdentity, Freshness, PoolTerms, Power, SourceRef, Value } from "./types.js";

export interface LaunchSection {
  coin: CoinIdentity;
  /** Null when the launch receipt could not be read: the terms are then unknown, not guessed from the index. */
  pool: PoolTerms | null;
  contracts: ContractIdentity[];
  powers: Power[];
  checks: Check[];
}

export const TOTAL_SUPPLY = 10n ** 27n;
export const TOKEN_DECIMALS = 18;
export const LP_FEE = 0;
export const TICK_SPACING = 200;
const Q96 = 1n << 96n;
const ZERO_SALT = "0x" + "00".repeat(32);

/** `LaunchMath.liquidityForAmount0`: liquidity of a position holding only the coin, rounded down. */
export function liquidityForAmount0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  return (amount0 * ((sqrtA * sqrtB) / Q96)) / (sqrtB - sqrtA);
}

/** Uniswap v4 `SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, roundUp = true)`: what the pool asks for. */
export function amount0ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint): bigint {
  const n = (liquidity << 96n) * (sqrtB - sqrtA);
  const a = n / sqrtB + (n % sqrtB === 0n ? 0n : 1n);
  return a / sqrtA + (a % sqrtA === 0n ? 0n : 1n);
}

type Args = Record<string, unknown>;
interface Decoded {
  log: RawLog;
  args: Args;
}

function decode(abi: Abi, log: RawLog, name: string): Args | null {
  try {
    const d = decodeEventLog({ abi, topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex, strict: true });
    return d.eventName === name ? ((d.args ?? {}) as unknown as Args) : null;
  } catch {
    return null;
  }
}

const all = (logs: RawLog[], abi: Abi, name: string, pred: (a: Args, l: RawLog) => boolean = () => true): Decoded[] => {
  const out: Decoded[] = [];
  for (const log of logs) {
    const args = decode(abi, log, name);
    if (args && pred(args, log)) out.push({ log, args });
  }
  return out;
};

const lc = (v: unknown) => String(v).toLowerCase();
const abs = (v: bigint) => (v < 0n ? -v : v);

export function buildLaunchSection(c: CoinCapture): LaunchSection {
  const s = c.set;
  const v2 = s.contractSet === 2;
  const chainId = c.network.chainId;
  const token = c.token.toLowerCase();
  const st = c.state;
  const page = c.index.coin;
  const head = st.head;
  const checks: Check[] = [];

  const padAbi = (v2 ? runeLaunchpadV2Abi : runeLaunchpadAbi) as Abi;
  const hookAbi = (v2 ? bnbenchHookV2Abi : bnbenchHookAbi) as Abi;
  const vaultAbi = (v2 ? feeVaultV2Abi : feeVaultAbi) as Abi;
  const pmAbi = poolManagerEvents as unknown as Abi;
  const ercAbi = erc20Events as unknown as Abi;

  const at = (cp: BscCheckpoint): Freshness => ({ bsc: cp, stale: false });
  const today = at(head);
  const callRef = (address: string, call: string): SourceRef => ({ kind: "bsc_call", chainId, address, call, blockNumber: head.blockNumber, blockHash: head.blockHash });
  const pageRef = (note: string): SourceRef => ({ kind: "bnbench_index", table: "coins", note });
  const push = (i: CheckInput) => checks.push(mkCheck(i));
  const failedReason = (path: string) => `The read ${path} failed at block ${head.blockNumber}: ${st.failed[path] ?? "no answer"}.`;

  // -----------------------------------------------------------------------------------------------
  // Code: is the program at each address the one this repository builds?
  // -----------------------------------------------------------------------------------------------
  const launch = c.launch;
  const logs = launch?.receipt.logs ?? [];
  const lb = launch?.block ?? null;
  const launchAt = lb ? at(lb) : today;
  const logRef = (l: RawLog, event: string): SourceRef => ({
    kind: "bsc_log",
    chainId,
    txHash: launch!.receipt.transactionHash,
    logIndex: l.logIndex,
    address: l.address,
    event,
    blockNumber: launch!.receipt.blockNumber,
    blockHash: launch!.receipt.blockHash,
  });

  // TokenCreated for this token, from whichever contract emitted it
  const created = all(logs, padAbi, "TokenCreated", (a) => lc(a.token) === token);
  const tc = created.find((d) => d.log.address === s.launchpad) ?? created[0] ?? null;
  const tokenName = tc ? String(tc.args.name) : st.token.name;

  const codeOf = (address: string): CodeCapture | undefined => c.code.find((x) => x.address === address.toLowerCase());
  const roles: { role: ContractIdentity["role"]; address: string }[] = [
    { role: "token", address: token },
    { role: "launchpad", address: s.launchpad },
    { role: "hook", address: s.hook },
    { role: "feeVault", address: s.feeVault },
    { role: "router", address: s.router },
    { role: "bridge", address: s.bridge },
    { role: "poolManager", address: s.poolManager },
  ];
  const ROLE_NAME: Record<ContractIdentity["role"], string> = {
    token: "token",
    launchpad: "launchpad",
    hook: "hook",
    feeVault: "fee vault",
    router: "router",
    bridge: "bridge",
    poolManager: "PoolManager",
  };
  const matched: Partial<Record<CodeRole, boolean>> = {};
  const contracts: ContractIdentity[] = [];
  for (const { role, address } of roles) {
    const cap = codeOf(address);
    const refName = c.references.roles[`${s.contractSet}.${role}`] ?? null;
    const build = refName ? (c.references.builds.find((b) => b.name === refName) ?? null) : null;
    const id: ContractIdentity = { role, address, codeHash: null, reference: build ? build.name : null, match: "not_read" };
    const base = {
      id: `code.${role}`,
      section: "identity" as const,
      claim: `The ${ROLE_NAME[role]} at ${address} runs the code this repository builds.`,
      method: "code_match" as const,
      scope:
        "Compares the runtime code at the address, byte for byte, with a reference build. It does not prove the source is free of mistakes, and it says nothing about contracts this one calls.",
      inputs: { address, code: cap?.code ?? null, reference: build?.templateHash ?? null },
    };
    if (!cap) {
      push({ ...base, result: "unknown", reasonCode: "code_not_read", reason: "The code at this address was not read.", freshness: today, sources: [] });
      contracts.push(id);
      continue;
    }
    const src: SourceRef[] = [];
    let m: CodeMatch | null = null;
    if (build) {
      if (role === "token" && tokenName === null) {
        // the token's fixed values include its name: without it nothing can be computed, and nothing is guessed
        push({ ...base, result: "unknown", reasonCode: "name_not_read", reason: "The token's name could not be read, so the values fixed in its code cannot be computed.", freshness: at(cap.at), sources: src });
        contracts.push(id);
        continue;
      }
      m = matchCode(cap.code, build, expectedImmutables(role, s, chainId, { address: token, name: tokenName ?? "" }));
      id.codeHash = m.codeHash;
    } else {
      // no reference: the hash is still worth showing
      id.codeHash = cap.code === "0x" ? null : keccak256(cap.code as Hex);
    }
    if (id.codeHash) src.push({ kind: "bsc_code", chainId, address, codeHash: id.codeHash, blockNumber: cap.at.blockNumber, blockHash: cap.at.blockHash });
    if (!build || !m) {
      id.match = "no_reference";
      push({
        ...base,
        result: "unknown",
        reasonCode: "no_reference",
        reason:
          role === "poolManager"
            ? "The PoolManager is Uniswap's own deployment. The reference builds in use hold no build of it, so its code is not compared; the address is the one in the deployment registry."
            : "There is no reference build for this contract in the repository.",
        observed: id.codeHash ? vHash(id.codeHash) : undefined,
        freshness: at(cap.at),
        sources: src,
      });
      contracts.push(id);
      continue;
    }
    src.push({ kind: "artifact", path: `packages/caliper/references.json#${build.name}`, sha256: build.artifactSha256 });
    const observedSlots = m.immutables.filter((x) => x.status === "observed").map((x) => ({ name: x.name, value: x.observed }));
    if (observedSlots.length) id.observedImmutables = observedSlots;
    if (m.match === "match") {
      id.match = "match";
      matched[role] = true;
      push({
        ...base,
        result: "pass",
        expected: vText(build.name),
        observed: vText(build.name),
        assumptions: [
          `The reference build is ${build.source}${build.sourceCommit ? ` at commit ${build.sourceCommit}` : ""} compiled with solc ${build.compiler}, optimizer ${build.optimizerRuns} runs, EVM ${build.evmVersion}${build.viaIr ? ", via IR" : ""}.`,
          ...(role === "poolManager" ? ["This is Uniswap's contract, not BNBench's: the match says the address runs Uniswap v4's published PoolManager source, nothing more."] : []),
          ...(observedSlots.length
            ? [`Fixed values that cannot be computed from public inputs were read, not matched: ${observedSlots.map((o) => `${o.name} = ${o.value}`).join("; ")}.`]
            : ["Every value fixed in the code at deployment was computed from the deployment registry, the chain id and the coin's name, and compared."]),
        ],
        freshness: at(cap.at),
        sources: src,
      });
    } else {
      id.match = "mismatch";
      if (m.firstDiffOffset !== null) id.firstDiffOffset = m.firstDiffOffset;
      push({
        ...base,
        result: "mismatch",
        reasonCode: "code_differs",
        reason: m.reason ?? "The code differs from the reference build.",
        expected: vText(build.name),
        observed: vHash(m.codeHash),
        freshness: at(cap.at),
        sources: src,
      });
    }
    contracts.push(id);
  }

  // -----------------------------------------------------------------------------------------------
  // No launch receipt: say so, check what today's reads allow, and stop.
  // -----------------------------------------------------------------------------------------------
  const powers = buildPowers(c, matched);
  const feeReceiver = st.feeVault.creatorOf;
  const labels: ("satoshi" | "x")[] = [...(page.satoshi ? (["satoshi"] as const) : []), ...(page.viaX ? (["x"] as const) : [])];

  if (!launch || !lb) {
    const why = c.launchMissing ?? "The launch transaction was not read.";
    for (const [id, claim] of [
      ["identity.launch_receipt", "The launch transaction succeeded and its block is still part of the chain."],
      ["identity.emitter", "The coin was created by the launchpad of its contract set."],
      ["launch.pool_id", "The pool id is the one computed from the coin, its quote token and the hook."],
      ["launch.supply", "One billion coins with 18 decimals were minted once, to the launchpad."],
      ["launch.liquidity", "The whole supply went into the pool as one position owned by the launchpad."],
    ] as const) {
      push({
        id,
        section: id.startsWith("identity") ? "identity" : "launch",
        claim,
        method: "onchain",
        result: "unknown",
        reasonCode: "launch_not_read",
        reason: why,
        scope: "Needs the launch transaction's receipt.",
        freshness: today,
        sources: [],
        inputs: { token, why },
      });
    }
    return {
      coin: {
        token,
        name: st.token.name ?? page.name,
        symbol: st.token.symbol ?? page.symbol,
        contractSet: s.contractSet,
        creator: page.creator.toLowerCase(),
        launchSender: "",
        launchTo: "",
        launchKind: "unknown",
        launchTx: page.launchTx ?? "",
        launchBlock: page.createdBlock,
        launchBlockHash: "",
        ...(labels.length ? { labels } : {}),
        feeReceiver,
      },
      pool: null,
      contracts,
      powers,
      checks,
    };
  }

  // -----------------------------------------------------------------------------------------------
  // The launch transaction's logs
  // -----------------------------------------------------------------------------------------------
  const r = launch.receipt;
  const txRef: SourceRef = { kind: "bsc_tx", chainId, txHash: r.transactionHash, blockNumber: r.blockNumber, blockHash: r.blockHash };

  const poolCreated = all(logs, padAbi, "PoolCreated", (a) => lc(a.token) === token);
  const pc = poolCreated.find((d) => d.log.address === s.launchpad) ?? poolCreated[0] ?? null;
  const registered = all(logs, hookAbi, "PoolRegistered", (a) => lc(a.token) === token);
  const pr = registered.find((d) => d.log.address === s.hook) ?? registered[0] ?? null;
  const vaultReg = all(logs, vaultAbi, "TokenRegistered", (a) => lc(a.token) === token)[0] ?? null;
  const inits = all(logs, pmAbi, "Initialize", (a) => lc(a.currency0) === token || lc(a.currency1) === token);
  const init = inits.find((d) => d.log.address === s.poolManager) ?? inits[0] ?? null;
  // the quote token as the chain names it: the PoolManager's own Initialize log, else the set-2 PoolCreated log
  const chainQuote = init ? (lc(init.args.currency0) === token ? lc(init.args.currency1) : lc(init.args.currency0)) : pc && v2 ? lc(pc.args.quote) : null;
  const expectedQuote = (page.quote ?? s.btcb).toLowerCase();
  const quoteForId = chainQuote ?? expectedQuote;
  const computedPoolId = poolIdOf({ currency0: token, currency1: quoteForId, fee: LP_FEE, tickSpacing: TICK_SPACING, hooks: s.hook });
  const modifies = all(logs, pmAbi, "ModifyLiquidity", (a) => lc(a.id) === computedPoolId);
  const ml = modifies[0] ?? null;
  const transfers = all(logs, ercAbi, "Transfer", (_a, l) => l.address === token);
  const mints = transfers.filter((d) => lc(d.args.from) === ZERO);

  // ---- identity
  const canonical = r.status === "success" && r.blockHash === lb.blockHash;
  push({
    id: "identity.launch_receipt",
    section: "identity",
    claim: "The launch transaction succeeded and its block is still part of the chain.",
    method: "onchain",
    result: canonical ? "pass" : "mismatch",
    ...(canonical
      ? {}
      : r.status !== "success"
        ? { reasonCode: "launch_reverted", reason: "The transaction the index names as the launch did not succeed." }
        : { reasonCode: "not_canonical", reason: `The receipt names block ${r.blockHash}, but block ${r.blockNumber} of the chain is now ${lb.blockHash}: the launch block was reorganised away.` }),
    expected: vHash(r.blockHash),
    observed: vHash(lb.blockHash),
    assumptions: ["The node asked is honest about the chain; a second node can be asked for the same block number."],
    scope: "The receipt's block hash against the block the node returns for that number at capture time.",
    freshness: launchAt,
    sources: [txRef],
    inputs: { tx: r.transactionHash, status: r.status, receiptBlock: r.blockHash, chainBlock: lb.blockHash },
  });

  push({
    id: "identity.emitter",
    section: "identity",
    claim: `The coin was created by the launchpad of contract set ${s.contractSet}.`,
    method: "onchain",
    ...(tc
      ? { expected: vAddress(s.launchpad), observed: vAddress(tc.log.address) }
      : { result: "mismatch", reasonCode: "no_token_created", reason: "The transaction holds no TokenCreated log for this token. It is not a BNBench launch of it.", expected: vAddress(s.launchpad) }),
    ...(tc && tc.log.address !== s.launchpad
      ? { reasonCode: "wrong_emitter", reason: `The TokenCreated log for this token was emitted by ${tc.log.address}, which is not the launchpad in the deployment registry.` }
      : {}),
    assumptions: ["The launchpad address comes from contracts/deployments, the registry the site itself uses."],
    scope: "Who emitted the TokenCreated log naming this token. A token whose log comes from any other contract is not treated as a BNBench launch.",
    freshness: launchAt,
    sources: tc ? [logRef(tc.log, "TokenCreated")] : [txRef],
    inputs: { token, launchpad: s.launchpad, emitter: tc?.log.address ?? null },
  });

  // which set's launchpad emitted the log, against the set the page lists
  const setOnChain = tc && tc.log.address === s.launchpad ? s.contractSet : null;
  push({
    id: "identity.set",
    section: "identity",
    claim: `The page lists this coin under contract set ${page.contractSet}.`,
    method: "onchain",
    expected: vInt(page.contractSet),
    ...(setOnChain !== null ? { observed: vInt(setOnChain) } : { result: "unknown", reasonCode: "emitter_unknown", reason: "The launch log does not come from a launchpad in the registry, so the set cannot be told from the chain." }),
    scope: "The set is told from the launchpad that emitted the launch log, never from the ticker or from the newest deployment.",
    freshness: launchAt,
    sources: [...(tc ? [logRef(tc.log, "TokenCreated")] : []), pageRef("contract_set")],
    inputs: { page: page.contractSet, emitter: tc?.log.address ?? null, launchpad: s.launchpad },
  });

  if (tc) {
    const chainName = `${String(tc.args.name)} (${String(tc.args.symbol)})`;
    push({
      id: "identity.name",
      section: "identity",
      claim: "The name and ticker on the page are the ones the coin was created with.",
      method: "onchain",
      expected: vText(`${page.name} (${page.symbol})`),
      observed: vText(chainName),
      scope: "Names are not unique: two coins may share a ticker. The address identifies the coin.",
      freshness: launchAt,
      sources: [logRef(tc.log, "TokenCreated"), pageRef("name, symbol")],
      inputs: { page: [page.name, page.symbol], chain: [tc.args.name, tc.args.symbol] },
    });
  }

  // ---- pool identity
  {
    const seen: [string, string | null][] = [
      ["the launchpad's PoolCreated log", pc ? lc(pc.args.poolId) : null],
      ["the hook's PoolRegistered log", pr ? lc(pr.args.poolId) : null],
      ["the PoolManager's Initialize log", init ? lc(init.args.id) : null],
      ["the coin's page", page.poolId ? page.poolId.toLowerCase() : null],
    ];
    const missing = seen.filter(([, v]) => v === null).map(([n]) => n);
    const differing = seen.filter(([, v]) => v !== null && v !== computedPoolId);
    push({
      id: "launch.pool_id",
      section: "launch",
      claim: "The pool id is the one computed from the coin, its quote token, a zero pool fee, tick spacing 200 and the set's hook.",
      method: "onchain",
      expected: vHash(computedPoolId),
      ...(differing.length
        ? { observed: vHash(differing[0]![1]!), reasonCode: "pool_id_differs", reason: `${differing.map(([n]) => n).join(" and ")} name${differing.length === 1 ? "s" : ""} a different pool id.` }
        : missing.length
          ? { result: "unknown" as const, reasonCode: "log_missing", reason: `Not found: ${missing.join(", ")}.` }
          : { observed: vHash(computedPoolId) }),
      assumptions: ["The hook address comes from the deployment registry; the quote token from the PoolManager's Initialize log."],
      scope: "keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)) recomputed here and compared with three logs of the launch and with the page.",
      freshness: launchAt,
      sources: [...(pc ? [logRef(pc.log, "PoolCreated")] : []), ...(pr ? [logRef(pr.log, "PoolRegistered")] : []), ...(init ? [logRef(init.log, "Initialize")] : []), pageRef("pool_id")],
      inputs: { token, quote: quoteForId, hook: s.hook, seen },
    });
  }

  const need = (id: string, claim: string, what: string, section: "launch" | "identity" = "launch") =>
    push({ id, section, claim, method: "onchain", result: "unknown", reasonCode: "log_missing", reason: `Not found in the launch transaction: ${what}.`, scope: "Needs that log.", freshness: launchAt, sources: [txRef], inputs: { id, token } });

  if (init) {
    const iref = logRef(init.log, "Initialize");
    push({
      id: "launch.currency_order",
      section: "launch",
      claim: "The coin is the pool's first currency, so its single position is in range from the first block.",
      method: "onchain",
      expected: vAddress(token),
      observed: vAddress(lc(init.args.currency0)),
      scope: "currency0 of the PoolManager's Initialize log. The pool sorts currencies by address.",
      freshness: launchAt,
      sources: [iref],
      inputs: { currency0: init.args.currency0, currency1: init.args.currency1 },
    });
    push({
      id: "launch.pair",
      section: "launch",
      claim: "The pool charges no pool fee of its own and uses tick spacing 200.",
      method: "onchain",
      expected: vText(`fee ${LP_FEE}, tick spacing ${TICK_SPACING}`),
      observed: vText(`fee ${Number(init.args.fee)}, tick spacing ${Number(init.args.tickSpacing)}`),
      scope: "The pool key in the PoolManager's Initialize log. The whole trading fee is charged by the hook.",
      freshness: launchAt,
      sources: [iref],
      inputs: { fee: Number(init.args.fee), tickSpacing: Number(init.args.tickSpacing) },
    });
    const hookEmitterOk = !pr || pr.log.address === s.hook;
    push({
      id: "launch.hook",
      section: "launch",
      claim: `The pool's hook is the hook of contract set ${s.contractSet}.`,
      method: "onchain",
      expected: vAddress(s.hook),
      observed: vAddress(hookEmitterOk ? lc(init.args.hooks) : pr!.log.address),
      ...(hookEmitterOk ? {} : { reasonCode: "wrong_emitter", reason: `The PoolRegistered log for this coin was emitted by ${pr!.log.address}, not by the set's hook.` }),
      scope: "The hook named in the pool key, and the contract that emitted PoolRegistered. A pool's hook can never be changed.",
      freshness: launchAt,
      sources: [iref, ...(pr ? [logRef(pr.log, "PoolRegistered")] : [])],
      inputs: { hooks: init.args.hooks, registeredBy: pr?.log.address ?? null, hook: s.hook },
    });
    const pmToday = [st.hook.poolManager, st.launchpad.poolManager];
    const pmBad = pmToday.find((x) => x !== null && x !== s.poolManager);
    push({
      id: "launch.pool_manager",
      section: "launch",
      claim: "The pool lives in the PoolManager named in the deployment registry.",
      method: "onchain",
      expected: vAddress(s.poolManager),
      observed: vAddress(pmBad ?? init.log.address),
      ...(pmBad ? { reasonCode: "wiring_differs", reason: "The hook or the launchpad points at another PoolManager today." } : {}),
      scope: "The contract that emitted Initialize for this pool, and the PoolManager the hook and launchpad are built against.",
      freshness: launchAt,
      sources: [iref, callRef(s.hook, "poolManager()"), callRef(s.launchpad, "poolManager()")],
      inputs: { emitter: init.log.address, hook: st.hook.poolManager, launchpad: st.launchpad.poolManager },
    });
    push({
      id: "launch.quote",
      section: "launch",
      claim: `The coin is priced and traded in ${page.quoteSymbol ?? (page.quote ? "its quote token" : "BTCB")}, as the page says.`,
      method: "onchain",
      expected: vAddress(expectedQuote),
      observed: vAddress(chainQuote!),
      scope: "The pool's second currency in the Initialize log against the quote token the page shows (BTCB when the page names none).",
      freshness: launchAt,
      sources: [iref, pageRef("quote")],
      inputs: { page: page.quote, btcb: s.btcb, chain: chainQuote },
    });
  } else {
    need("launch.currency_order", "The coin is the pool's first currency.", "the PoolManager's Initialize log for this coin");
    need("launch.pair", "The pool charges no pool fee of its own and uses tick spacing 200.", "the PoolManager's Initialize log for this coin");
    need("launch.hook", `The pool's hook is the hook of contract set ${s.contractSet}.`, "the PoolManager's Initialize log for this coin");
    need("launch.pool_manager", "The pool lives in the PoolManager named in the deployment registry.", "the PoolManager's Initialize log for this coin");
    need("launch.quote", "The coin is priced and traded in the quote token the page shows.", "the PoolManager's Initialize log for this coin");
  }

  // ---- supply
  {
    const mintOk = mints.length === 1 && BigInt(mints[0]!.args.value as bigint) === TOTAL_SUPPLY && lc(mints[0]!.args.to) === s.launchpad;
    const supply = st.token.totalSupply;
    const dec = st.token.decimals;
    const src: SourceRef[] = [...mints.map((m) => logRef(m.log, "Transfer")), callRef(token, "totalSupply()"), callRef(token, "decimals()")];
    const base = {
      id: "launch.supply",
      section: "launch" as const,
      claim: "One billion coins with 18 decimals were minted once, to the launchpad, and that is the supply today.",
      method: "onchain" as const,
      expected: vAmount(amount(TOTAL_SUPPLY, token, TOKEN_DECIMALS, page.symbol)),
      scope:
        "The mint logs of the launch transaction, and totalSupply() and decimals() at the report's block. That no coin can be minted later is a statement about the code: see launch.fixed_supply_code.",
      freshness: today,
      sources: src,
      inputs: { mints: mints.map((m) => [lc(m.args.to), String(m.args.value)]), totalSupply: supply, decimals: dec },
    };
    if (supply === null || dec === null) {
      push({ ...base, result: "unknown", reasonCode: "read_failed", reason: failedReason(supply === null ? "token.totalSupply" : "token.decimals") });
    } else if (!mintOk) {
      push({
        ...base,
        result: "mismatch",
        reasonCode: "mint_differs",
        reason:
          mints.length === 0
            ? "The launch transaction holds no mint of this token."
            : mints.length > 1
              ? `The launch transaction holds ${mints.length} mints of this token; one is expected.`
              : "The launch mint is not 1,000,000,000 coins to the launchpad.",
        observed: vAmount(amount(mints.reduce((a, m) => a + BigInt(m.args.value as bigint), 0n), token, TOKEN_DECIMALS, page.symbol)),
      });
    } else if (dec !== TOKEN_DECIMALS) {
      push({ ...base, result: "mismatch", reasonCode: "decimals_differ", reason: `The token reports ${dec} decimals; 18 are expected.`, observed: vAmount(amount(supply, token, dec, page.symbol)) });
    } else {
      push({ ...base, observed: vAmount(amount(supply, token, dec, page.symbol)) });
    }
  }
  {
    const t = contracts.find((x) => x.role === "token")!;
    push({
      id: "launch.fixed_supply_code",
      section: "launch",
      claim: "The token's code has no way to mint, burn, block, pause or tax after launch.",
      method: "code_match",
      result: t.match === "match" ? "pass" : t.match === "mismatch" ? "mismatch" : "unknown",
      ...(t.match === "match"
        ? {}
        : t.match === "mismatch"
          ? { reasonCode: "code_differs", reason: "The token's code is not the reference build, so nothing can be said about what it can do." }
          : { reasonCode: "code_not_compared", reason: "The token's code was not compared with a reference build." }),
      assumptions: [
        `The statement is read off the source of the reference build (${t.reference ?? "none"}): a fixed-supply ERC-20 with permit and no owner. It holds for this address because the code here equals that build.`,
      ],
      scope: "A property of the matched source code, not an observation of a balance. A missing function in an interface would prove nothing; equal code does.",
      freshness: today,
      sources: t.codeHash ? [{ kind: "bsc_code", chainId, address: token, codeHash: t.codeHash, blockNumber: head.blockNumber, blockHash: head.blockHash }] : [],
      inputs: { token, match: t.match, reference: t.reference },
    });
  }

  // ---- liquidity placement
  const tickLower = ml ? Number(ml.args.tickLower) : pc ? Number(pc.args.tickLower) : null;
  const tickUpper = ml ? Number(ml.args.tickUpper) : pc ? Number(pc.args.tickUpper) : null;
  const launchLiquidity = pc ? BigInt(pc.args.liquidity as bigint) : null;
  const maxTick = maxUsableTick(TICK_SPACING);
  let deposited: bigint | null = null;
  if (ml && pc && tickLower !== null && tickUpper !== null && launchLiquidity !== null) {
    const sqrtA = getSqrtPriceAtTick(tickLower);
    const sqrtB = getSqrtPriceAtTick(maxTick);
    const wantL = liquidityForAmount0(sqrtA, sqrtB, TOTAL_SUPPLY);
    const gotL = BigInt(ml.args.liquidityDelta as bigint);
    const problems: string[] = [];
    if (ml.log.address !== s.poolManager) problems.push(`the liquidity log comes from ${ml.log.address}, not the PoolManager`);
    if (lc(ml.args.sender) !== s.launchpad) problems.push(`the position was added by ${lc(ml.args.sender)}, not by the launchpad`);
    if (tickUpper !== maxTick) problems.push(`the range ends at tick ${tickUpper}, not at ${maxTick}`);
    if (tickLower !== Number(pc.args.tickLower)) problems.push(`the range starts at tick ${tickLower}; the launchpad logged ${Number(pc.args.tickLower)}`);
    if (lc(ml.args.salt) !== ZERO_SALT) problems.push("the position uses a salt");
    if (gotL !== launchLiquidity) problems.push(`the launchpad logged liquidity ${launchLiquidity}`);
    if (modifies.length !== 1) problems.push(`the transaction changes this pool's liquidity ${modifies.length} times`);
    push({
      id: "launch.liquidity",
      section: "launch",
      claim: "The whole supply was placed as one position owned by the launchpad, from the opening price to the top of the range.",
      method: "onchain",
      expected: vInt(wantL, "units"),
      observed: vInt(gotL, "units"),
      ...(problems.length ? { result: "mismatch" as const, reasonCode: "position_differs", reason: `In the launch transaction ${problems.join("; ")}.` } : {}),
      assumptions: ["The expected liquidity is recomputed here from one billion coins and the two range ticks, with the launchpad's own rounding (down)."],
      scope:
        "The PoolManager's ModifyLiquidity log of the launch: who added the position, its range and its size. It shows where the supply went at launch, not what the pool holds now.",
      freshness: launchAt,
      sources: [logRef(ml.log, "ModifyLiquidity"), logRef(pc.log, "PoolCreated")],
      inputs: { tickLower, tickUpper, liquidityDelta: gotL.toString(), sender: lc(ml.args.sender), logged: launchLiquidity.toString(), count: modifies.length },
    });

    // what the launchpad actually paid in: its own Transfer to the PoolManager right after the position
    const dep = transfers.find((d) => lc(d.args.from) === s.launchpad && lc(d.args.to) === s.poolManager && d.log.logIndex > ml.log.logIndex) ?? null;
    const wantDeposit = amount0ForLiquidity(sqrtA, sqrtB, gotL);
    if (dep) deposited = BigInt(dep.args.value as bigint);
    push({
      id: "launch.deposit",
      section: "launch",
      claim: "The launchpad paid the coins for that position into the pool; only rounding dust stayed behind.",
      method: "onchain",
      expected: vAmount(amount(wantDeposit, token, TOKEN_DECIMALS, page.symbol)),
      ...(dep
        ? { observed: vAmount(amount(deposited!, token, TOKEN_DECIMALS, page.symbol)) }
        : { result: "unknown" as const, reasonCode: "log_missing", reason: "The launch transaction holds no transfer of the coin from the launchpad to the PoolManager after the position was added." }),
      assumptions: [
        "The expected amount is what Uniswap v4 asks for a position of that size and range (rounded up), recomputed here.",
        ...(dep ? [`Supply minus the deposit is ${TOTAL_SUPPLY - deposited!} raw units out of 10^27. They stay in the launchpad, which has no function that moves them.`] : []),
      ],
      scope: "The token's own Transfer log in the launch transaction. The amount deposited is never inferred from a later balance, which other transfers can change.",
      freshness: launchAt,
      sources: dep ? [logRef(dep.log, "Transfer"), logRef(ml.log, "ModifyLiquidity")] : [logRef(ml.log, "ModifyLiquidity")],
      inputs: { expected: wantDeposit.toString(), deposited: deposited?.toString() ?? null },
    });
  } else {
    need("launch.liquidity", "The whole supply was placed as one position owned by the launchpad.", "the PoolManager's ModifyLiquidity log for this pool, or the launchpad's PoolCreated log");
    need("launch.deposit", "The launchpad paid the coins for that position into the pool.", "the PoolManager's ModifyLiquidity log for this pool");
  }

  // ---- the creator's own buy in the launch transaction
  {
    const swaps = all(logs, pmAbi, "Swap", (a, l) => l.address === s.poolManager && lc(a.id) === computedPoolId && lc(a.sender) === s.launchpad);
    const base = {
      id: "launch.dev_buy",
      section: "launch" as const,
      claim: "The creator's buy in the launch transaction paid out exactly the coins the pool swapped.",
      method: "onchain" as const,
      scope:
        "A buy by the launchpad inside the launch transaction. The coins are read from the PoolManager's Swap log and the token's Transfer log, not from the creator's balance afterwards.",
      freshness: launchAt,
    };
    if (swaps.length === 0) {
      push({ ...base, result: "not_applicable", reasonCode: "no_dev_buy", reason: "The launch transaction holds no buy by the launchpad.", sources: [txRef], inputs: { swaps: 0 } });
    } else {
      const sw = swaps[0]!;
      const out = abs(BigInt(sw.args.amount0 as bigint));
      const creator = tc ? lc(tc.args.creator) : page.creator.toLowerCase();
      const pay = transfers.find((d) => lc(d.args.from) === s.poolManager && d.log.logIndex > sw.log.logIndex) ?? null;
      const toCreator = pay ? lc(pay.args.to) === creator : false;
      push({
        ...base,
        expected: vAmount(amount(out, token, TOKEN_DECIMALS, page.symbol)),
        ...(pay
          ? { observed: vAmount(amount(BigInt(pay.args.value as bigint), token, TOKEN_DECIMALS, page.symbol)) }
          : { result: "unknown" as const, reasonCode: "log_missing", reason: "No transfer of the coin out of the PoolManager follows the launchpad's swap." }),
        ...(pay && !toCreator ? { result: "mismatch" as const, reasonCode: "recipient_differs", reason: `The coins of the launch buy went to ${lc(pay.args.to)}, not to the creator ${creator}.` } : {}),
        ...(swaps.length > 1 ? { result: "unknown" as const, reasonCode: "several_swaps", reason: `The launchpad swapped ${swaps.length} times in the launch transaction; one buy is expected.` } : {}),
        assumptions: ["The launchpad's own buy at launch pays the pool's trading fee but no anti-sniper surcharge."],
        sources: [logRef(sw.log, "Swap"), ...(pay ? [logRef(pay.log, "Transfer")] : [])],
        inputs: { out: out.toString(), paid: pay ? String(pay.args.value) : null, to: pay ? lc(pay.args.to) : null, creator },
      });
    }
  }

  // ---- terms on the page against the hook's registration log
  const isBuyback = pr && !v2 ? Boolean(pr.args.buyback) : null;
  const term = (id: string, claim: string, pageValue: Value, chainValue: Value | null, scope: string, note: string, extra: Partial<CheckInput> = {}) =>
    push({
      id,
      section: "launch",
      claim,
      method: "onchain",
      expected: pageValue,
      ...(chainValue ? { observed: chainValue } : { result: "unknown" as const, reasonCode: "log_missing", reason: "The hook's PoolRegistered log for this coin was not found in the launch transaction." }),
      scope,
      freshness: launchAt,
      sources: [...(pr ? [logRef(pr.log, "PoolRegistered")] : []), pageRef(note)],
      inputs: { id, page: pageValue, chain: chainValue },
      ...extra,
    });
  const fixedScope = "The hook's PoolRegistered log of the launch, written once. The hook has no function that changes a pool's rates.";
  term(
    "launch.creator_fee",
    `The creator fee is ${page.creatorFeeBps} bps, as the page says.`,
    vInt(page.creatorFeeBps, "bps"),
    pr ? vInt(Number(pr.args.creatorFeeBps), "bps") : null,
    fixedScope,
    "creator_fee_bps",
  );
  term(
    "launch.protocol_fee",
    `The protocol fee is ${page.protocolFeeBps} bps, as the page says.`,
    vInt(page.protocolFeeBps, "bps"),
    pr ? vInt(Number(pr.args.protocolFeeBps), "bps") : null,
    fixedScope,
    "protocol_fee_bps",
  );
  const sniperText = (fee: number, dur: number) => (fee === 0 ? "off" : `${fee} bps falling to zero over ${dur} s`);
  term(
    "launch.sniper",
    `The anti-sniper surcharge on buys is ${sniperText(page.sniperFeeBps, page.sniperDuration)}, as the page says.`,
    vText(sniperText(page.sniperFeeBps, page.sniperDuration)),
    pr ? vText(sniperText(Number(pr.args.sniperFeeBps), Number(pr.args.sniperDuration))) : null,
    `${fixedScope} The window starts at the launch block's time.`,
    "sniper_fee_bps, sniper_duration",
  );
  {
    const pageShare = v2 ? page.buybackShareBps : page.buyback ? 10_000 : page.buybackShareBps;
    const chainShare = pr ? (v2 ? Number(pr.args.buybackShareBps) : isBuyback ? 10_000 : 0) : null;
    const pageFlagOdd = !v2 && page.buyback !== (page.buybackShareBps === 10_000) && page.buybackShareBps !== 0;
    term(
      "launch.buyback_share",
      `${pageShare / 100}% of the creator's part of each fee buys the coin back, as the page says.`,
      vInt(pageShare, "bps"),
      chainShare === null ? null : vInt(chainShare, "bps"),
      v2 ? fixedScope : `${fixedScope} A first-set pool either pays its creator (0) or spends the whole creator part on the buyback (10,000).`,
      "buyback, buyback_share_bps",
      pageFlagOdd ? { assumptions: ["The page's buyback flag and buyback share disagree with each other; the flag was used."] } : {},
    );
  }
  if (v2) {
    term(
      "launch.sitter_discount",
      `Long holders can have up to ${page.sitterDiscountBps / 100}% of the creator fee waived on sells, as the page says.`,
      vInt(page.sitterDiscountBps, "bps"),
      pr ? vInt(Number(pr.args.sitterDiscountBps), "bps") : null,
      fixedScope,
      "sitter_discount_bps",
    );
  } else {
    push({
      id: "launch.sitter_discount",
      section: "launch",
      claim: "Long holders get no sell discount on a first-set coin.",
      method: "onchain",
      result: page.sitterDiscountBps === 0 ? "not_applicable" : "mismatch",
      reasonCode: page.sitterDiscountBps === 0 ? "set1_has_none" : "page_shows_discount",
      reason: page.sitterDiscountBps === 0 ? "The first contract set has no sitter discount." : `The page shows a sitter discount of ${page.sitterDiscountBps} bps, which the first contract set cannot have.`,
      scope: "The first set's hook has no seat-time rule.",
      freshness: launchAt,
      sources: [pageRef("sitter_discount_bps")],
      inputs: { page: page.sitterDiscountBps },
    });
  }

  if (tickLower !== null) {
    if (page.startTick === null) {
      push({
        id: "launch.start_tick",
        section: "launch",
        claim: "The pool opened at the tick the launch logged.",
        method: "onchain",
        result: init && Number(init.args.tick) === tickLower ? "pass" : init ? "mismatch" : "unknown",
        ...(init && Number(init.args.tick) !== tickLower ? { reasonCode: "tick_differs", reason: "The PoolManager initialised the pool at another tick than the position starts at." } : {}),
        ...(init ? {} : { reasonCode: "log_missing", reason: "The PoolManager's Initialize log for this coin was not found." }),
        expected: vInt(tickLower, "tick"),
        ...(init ? { observed: vInt(Number(init.args.tick), "tick") } : {}),
        assumptions: ["The index keeps no starting tick for a first-set coin, so there is no page value to compare: the two logs of the launch are compared with each other."],
        scope: "The start of the launch position against the tick in the PoolManager's Initialize log.",
        freshness: launchAt,
        sources: [...(init ? [logRef(init.log, "Initialize")] : []), ...(ml ? [logRef(ml.log, "ModifyLiquidity")] : [])],
        inputs: { tickLower, initTick: init ? Number(init.args.tick) : null },
      });
    } else {
      push({
        id: "launch.start_tick",
        section: "launch",
        claim: `The pool opened at tick ${page.startTick}, the depth the page shows.`,
        method: "onchain",
        expected: vInt(page.startTick, "tick"),
        ...(init ? { observed: vInt(Number(init.args.tick), "tick") } : { result: "unknown" as const, reasonCode: "log_missing", reason: "The PoolManager's Initialize log for this coin was not found." }),
        ...(init && Number(init.args.tick) === page.startTick && tickLower !== page.startTick
          ? { result: "mismatch" as const, reasonCode: "tick_differs", reason: `The position starts at tick ${tickLower}, not at the opening tick.` }
          : {}),
        scope: "The tick in the PoolManager's Initialize log and the start of the launch position, against the page.",
        freshness: launchAt,
        sources: [...(init ? [logRef(init.log, "Initialize")] : []), ...(ml ? [logRef(ml.log, "ModifyLiquidity")] : []), pageRef("start_tick")],
        inputs: { page: page.startTick, tickLower, initTick: init ? Number(init.args.tick) : null },
      });
    }
    const wantSqrt = getSqrtPriceAtTick(tickLower);
    const pcSqrt = pc ? BigInt(pc.args.sqrtPriceX96 as bigint) : null;
    push({
      id: "launch.opening_price",
      section: "launch",
      claim: "The opening price is exactly the price of the opening tick.",
      method: "onchain",
      expected: vInt(wantSqrt, "units"),
      ...(init ? { observed: vInt(BigInt(init.args.sqrtPriceX96 as bigint), "units") } : { result: "unknown" as const, reasonCode: "log_missing", reason: "The PoolManager's Initialize log for this coin was not found." }),
      ...(init && pcSqrt !== null && pcSqrt !== BigInt(init.args.sqrtPriceX96 as bigint) && BigInt(init.args.sqrtPriceX96 as bigint) === wantSqrt
        ? { result: "mismatch" as const, reasonCode: "log_differs", reason: "The launchpad's PoolCreated log names another opening price than the PoolManager's." }
        : {}),
      assumptions: ["The expected value is Uniswap v4's TickMath.getSqrtPriceAtTick, ported exactly (packages/caliper/src/tickmath.ts)."],
      scope:
        "sqrtPriceX96 in the PoolManager's Initialize log. The opening price is where the pool's only position starts and the floor no swap may end below. It is a rule of the pool, not a guarantee that anyone will buy there.",
      freshness: launchAt,
      sources: [...(init ? [logRef(init.log, "Initialize")] : []), ...(pc ? [logRef(pc.log, "PoolCreated")] : [])],
      inputs: { tickLower, expected: wantSqrt.toString(), init: init ? String(init.args.sqrtPriceX96) : null, poolCreated: pcSqrt?.toString() ?? null },
    });
  } else {
    need("launch.start_tick", "The pool opened at the tick the page shows.", "the launch position's range");
    need("launch.opening_price", "The opening price is exactly the price of the opening tick.", "the launch position's range");
  }

  if (tc) {
    const tref = logRef(tc.log, "TokenCreated");
    push({
      id: "launch.metadata_hash",
      section: "launch",
      claim: "The description, image and links on the page are the ones committed to at launch.",
      method: "onchain",
      expected: vHash(page.metadataHash),
      observed: vHash(lc(tc.args.metadataHash)),
      assumptions: ["The hash on the page is the hash of the metadata file the page is drawn from. Rehashing that file is a separate step this check does not make."],
      scope: "The metadata hash in the TokenCreated log against the hash the index holds for the coin's page.",
      freshness: launchAt,
      sources: [tref, pageRef("metadata_hash")],
      inputs: { page: page.metadataHash, chain: tc.args.metadataHash },
    });
    const creator = lc(tc.args.creator);
    const vaultCreator = vaultReg ? lc(vaultReg.args.creator) : null;
    push({
      id: "launch.creator",
      section: "launch",
      claim: "The creator on the page is the creator named in the launch.",
      method: "onchain",
      expected: vAddress(page.creator),
      observed: vAddress(creator),
      ...(vaultCreator !== null && vaultCreator !== creator && creator === page.creator.toLowerCase()
        ? { result: "mismatch" as const, reasonCode: "vault_differs", reason: `The fee vault registered ${vaultCreator} as the receiver of the creator's fees at launch, not the creator.` }
        : {}),
      assumptions: [
        `Four different roles, which may or may not be one person: the creator named in the launch (${creator}); the account that sent the transaction (${launch.tx.from}); the contract it was sent to (${launch.tx.to ?? "none"}); and the address the fee vault pays the creator's fees to today (${feeReceiver ?? "not read"}).`,
      ],
      scope: "TokenCreated.creator and the fee vault's registration in the launch transaction. The creator can hand the fee right to another address later; see the powers list.",
      freshness: launchAt,
      sources: [tref, ...(vaultReg ? [logRef(vaultReg.log, "TokenRegistered")] : []), txRef, pageRef("creator")],
      inputs: { page: page.creator, creator, vaultCreator, sender: launch.tx.from, to: launch.tx.to },
    });
  } else {
    need("launch.metadata_hash", "The description, image and links on the page are the ones committed to at launch.", "a TokenCreated log for this token");
    need("launch.creator", "The creator on the page is the creator named in the launch.", "a TokenCreated log for this token");
  }

  // -----------------------------------------------------------------------------------------------
  // Today (the capture's head block)
  // -----------------------------------------------------------------------------------------------
  {
    const pos = st.pool.positionLiquidity;
    const base = {
      id: "pool.position_today",
      section: "launch" as const,
      claim: "The launch position is still in the pool, whole.",
      method: "onchain" as const,
      assumptions: ["That the position cannot be removed later is a statement about code, checked separately (pool.liquidity_locked_code)."],
      scope:
        "The liquidity of the launchpad's position read from the PoolManager's storage at the report's block. A position that exists today is an observation of today; it does not by itself restrict the future.",
      freshness: today,
      sources: [callRef(s.poolManager, "extsload(position slot)"), callRef(s.poolManager, "extsload(pool liquidity slot)")],
      inputs: { launchLiquidity: launchLiquidity?.toString() ?? null, position: pos, pool: st.pool.liquidity, tickLower, tickUpper },
    };
    if (launchLiquidity === null) push({ ...base, result: "unknown", reasonCode: "log_missing", reason: "The launch liquidity is not known: the launchpad's PoolCreated log was not found." });
    else if (pos === null) push({ ...base, result: "unknown", reasonCode: "read_failed", reason: failedReason("pool.positionLiquidity"), expected: vInt(launchLiquidity, "units") });
    else push({ ...base, expected: vInt(launchLiquidity, "units"), observed: vInt(pos, "units") });
  }
  {
    const cfg = st.poolConfig;
    const base = {
      id: "pool.config_today",
      section: "launch" as const,
      claim: "The hook holds today the same terms the pool was registered with.",
      method: "onchain" as const,
      scope: "hook.poolConfig(poolId) at the report's block against the launch transaction's logs and the launch block's time.",
      freshness: today,
      sources: [callRef(s.hook, "poolConfig(poolId)"), ...(pr ? [logRef(pr.log, "PoolRegistered")] : [])],
    };
    if (cfg === null) push({ ...base, result: "unknown", reasonCode: "read_failed", reason: failedReason("poolConfig"), inputs: { cfg } });
    else if (!pr || !init) push({ ...base, result: "unknown", reasonCode: "log_missing", reason: "The launch logs to compare with were not found.", inputs: { cfg } });
    else {
      const want = {
        token,
        creatorFeeBps: Number(pr.args.creatorFeeBps),
        buybackShareBps: v2 ? Number(pr.args.buybackShareBps) : null,
        sitterDiscountBps: v2 ? Number(pr.args.sitterDiscountBps) : null,
        sniperFeeBps: Number(pr.args.sniperFeeBps),
        sniperDuration: Number(pr.args.sniperDuration),
        launchpad: v2 ? s.launchpad : null,
        launchedAt: lb.timestamp,
        startSqrtPriceX96: String(init.args.sqrtPriceX96),
        buyback: v2 ? null : Boolean(pr.args.buyback),
      };
      const diff = (Object.keys(want) as (keyof typeof want)[]).filter((k) => want[k] !== cfg[k]);
      const show = (o: Record<string, unknown>) => vText(diff.length ? diff.map((k) => `${k} ${String(o[k])}`).join(", ") : "same as at launch");
      push({
        ...base,
        expected: diff.length ? show(want) : vText("same as at launch"),
        observed: show(cfg as unknown as Record<string, unknown>),
        ...(diff.length ? { reasonCode: "config_differs", reason: `The hook's stored terms differ from the launch in: ${diff.join(", ")}.` } : {}),
        inputs: { want, cfg },
      });
    }
  }
  {
    // storage wiring that code alone does not pin: each side must point at the other
    const pairs: [string, string | null, string, string][] = [
      ["token.launchpad", st.token.launchpad, s.launchpad, "the token's launchpad"],
      ["launchpad.hook", st.launchpad.hook, s.hook, "the launchpad's hook"],
      ["hook.feeVault", st.hook.feeVault, s.feeVault, "the hook's fee vault"],
      ["feeVault.hook", st.feeVault.hook, s.hook, "the fee vault's hook"],
      ...(v2 ? [] : ([["hook.launchpad", st.hook.launchpad, s.launchpad, "the hook's launchpad"]] as [string, string | null, string, string][])),
      ["launchpad.coin", st.launchpad.coin ? st.launchpad.coin.poolId : null, computedPoolId, "the launchpad's record of the coin's pool"],
    ];
    const unread = pairs.filter(([, v]) => v === null);
    const wrong = pairs.filter(([, v, w]) => v !== null && v !== w);
    push({
      id: "pool.wiring_today",
      section: "launch",
      claim: "The token, launchpad, hook and fee vault point at each other as the deployment registry says.",
      method: "onchain",
      result: wrong.length ? "mismatch" : unread.length ? "unknown" : "pass",
      ...(wrong.length
        ? { reasonCode: "wiring_differs", reason: `Not as in the registry: ${wrong.map(([, v, w, n]) => `${n} is ${v} (expected ${w})`).join("; ")}.` }
        : unread.length
          ? { reasonCode: "read_failed", reason: failedReason(unread[0]![0]) }
          : {}),
      scope: "Getter reads at the report's block. Where a link is an immutable it is also covered by the code match; where it is storage set once, this read is the evidence.",
      freshness: today,
      sources: pairs.map(([p]) => callRef(p.startsWith("token") ? token : p.startsWith("launchpad") ? s.launchpad : p.startsWith("hook") ? s.hook : s.feeVault, `${p.split(".")[1]}()`)),
      inputs: { pairs },
    });
  }
  {
    const need1: CodeRole[] = v2 ? ["hook", "launchpad"] : ["launchpad", "hook"];
    const bad = need1.filter((r0) => contracts.find((x) => x.role === r0)!.match === "mismatch");
    const ok = need1.every((r0) => matched[r0]);
    push({
      id: "pool.liquidity_locked_code",
      section: "launch",
      claim: "The launch position cannot be removed: no contract that could remove it has a way to.",
      method: "code_match",
      result: ok ? "pass" : bad.length ? "mismatch" : "unknown",
      ...(ok
        ? {}
        : bad.length
          ? { reasonCode: "code_differs", reason: `The code of the ${bad.join(" and ")} is not the reference build, so the lock cannot be claimed.` }
          : { reasonCode: "code_not_compared", reason: "The launchpad's or the hook's code was not compared with a reference build." }),
      assumptions: [
        v2
          ? "Read off the matched source: BNBenchHookV2.beforeRemoveLiquidity always reverts, so the PoolManager refuses every removal from this pool, whoever asks; RuneLaunchpadV2, the position's owner, has no function that removes liquidity. Neither contract is upgradeable."
          : "Read off the matched source: RuneLaunchpad, the position's owner, has no function that removes liquidity and is not upgradeable; BNBenchHook lets only the launchpad add liquidity. The first set's hook does not itself refuse a removal, so this rests on the launchpad's code alone.",
        matched.poolManager
          ? "Uniswap's PoolManager lets only a position's owner change it; the PoolManager at this address equals Uniswap's source (code.poolManager)."
          : "Uniswap's PoolManager lets only a position's owner change it. Its code was not matched here, so this part is taken on trust.",
      ],
      scope: "A property of matched code, separate from the observation that the position exists today. It says nothing about the coin's price or about anyone's willingness to trade.",
      freshness: today,
      sources: need1.flatMap((r0) => {
        const x = contracts.find((y) => y.role === r0)!;
        return x.codeHash ? [{ kind: "bsc_code" as const, chainId, address: x.address, codeHash: x.codeHash, blockNumber: head.blockNumber, blockHash: head.blockHash }] : [];
      }),
      inputs: { set: s.contractSet, hook: contracts.find((x) => x.role === "hook")!.match, launchpad: contracts.find((x) => x.role === "launchpad")!.match },
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Identity and terms for the report's header
  // -----------------------------------------------------------------------------------------------
  const creator = tc ? lc(tc.args.creator) : page.creator.toLowerCase();
  const to = launch.tx.to ?? "";
  const launchKind: CoinIdentity["launchKind"] = to === s.launchpad ? "direct" : to === s.router ? "router" : tc && creator !== launch.tx.from ? "relayed" : "unknown";
  const coin: CoinIdentity = {
    token,
    name: tc ? String(tc.args.name) : (st.token.name ?? page.name),
    symbol: tc ? String(tc.args.symbol) : (st.token.symbol ?? page.symbol),
    contractSet: s.contractSet,
    creator,
    launchSender: launch.tx.from,
    launchTo: to,
    launchKind,
    launchTx: r.transactionHash,
    launchBlock: r.blockNumber,
    launchBlockHash: r.blockHash,
    ...(labels.length ? { labels } : {}),
    feeReceiver,
  };

  let pool: PoolTerms | null = null;
  if (pr && init && pc && tickLower !== null && tickUpper !== null && chainQuote) {
    pool = {
      poolId: lc(init.args.id),
      quote: chainQuote,
      quoteSymbol: chainQuote === s.btcb ? "BTCB" : (page.quoteSymbol ?? ""),
      lpFee: Number(init.args.fee),
      tickSpacing: Number(init.args.tickSpacing),
      hook: lc(init.args.hooks),
      startTick: Number(init.args.tick),
      startSqrtPriceX96: String(init.args.sqrtPriceX96),
      creatorFeeBps: Number(pr.args.creatorFeeBps),
      protocolFeeBps: Number(pr.args.protocolFeeBps),
      buybackShareBps: v2 ? Number(pr.args.buybackShareBps) : isBuyback ? 10_000 : 0,
      sitterDiscountBps: v2 ? Number(pr.args.sitterDiscountBps) : 0,
      sniperFeeBps: Number(pr.args.sniperFeeBps),
      sniperDuration: Number(pr.args.sniperDuration),
      launchedAt: lb.timestamp,
      liquidity: String(pc.args.liquidity),
      tickLower,
      tickUpper,
      ...(deposited !== null ? { deposited: deposited.toString(), dust: (TOTAL_SUPPLY - deposited).toString() } : {}),
    };
  }

  return { coin, pool, contracts, powers, checks };
}

export { expectedImmutables, matchCode } from "./codematch.js";
export { getSqrtPriceAtTick, maxUsableTick } from "./tickmath.js";
export { poolIdOf } from "./poolid.js";
export { unsupportedReason } from "./unsupported.js";
