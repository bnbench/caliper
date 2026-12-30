/**
 * Chain readers for a coin's report.
 *
 * Everything here is a public read through the caller's own node client. Call budgets are fixed and do
 * not grow with coins, trades or visitors:
 *   captureLaunch : 3 calls (receipt, transaction, block by number). Stable: cache by block hash, for good.
 *   captureCode   : 1 call for the block + 1 per address.
 *   captureState  : 2 calls (latest block, one Multicall3 `aggregate3` pinned to that block number).
 *   captureBasics : 4 calls (5 when the token is an EIP-1967 proxy).
 *
 * A read that fails is recorded in `failed` with the node's words and left `null`. It is never replaced by
 * a default, and a builder never reads a `null` as "no" or "zero".
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, stringToHex, toHex, type Abi, type Hex, type PublicClient } from "viem";
import {
  bnbenchHookAbi,
  bnbenchHookV2Abi,
  bnbenchRouterAbi,
  bnbenchRouterV2Abi,
  feeVaultAbi,
  feeVaultV2Abi,
  runeBridgeAbi,
  runeLaunchpadAbi,
  runeLaunchpadV2Abi,
  runeTokenAbi,
  runeTokenV2Abi,
} from "../abis.js";
import { DEAD } from "../abi.js";
import type { CodeCapture, LaunchCapture, RawLog, RawReceipt, RawTx, SetAddresses, StateCapture } from "../capture.js";
import { currencyId, decodeSlot0, poolLiquiditySlot, poolStateSlot, positionKey, positionSlot } from "../poolid.js";
import type { BscCheckpoint, NetworkInfo, UnsupportedReport } from "../types.js";

export interface ChainCapture {
  launch: LaunchCapture | null;
  launchMissing?: string;
  code: CodeCapture[];
  state: StateCapture;
}

/** Multicall3: the same address on BNB Smart Chain and its test network. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

const multicall3Abi = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
] as const;

/** The two PoolManager reads the report needs (v4-core IExtsload, IERC6909Claims). */
const poolManagerReadAbi = [
  { type: "function", name: "extsload", stateMutability: "view", inputs: [{ name: "slot", type: "bytes32" }], outputs: [{ type: "bytes32" }] },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "id", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;

const basicsAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const lower = (a: string) => a.toLowerCase();
const errText = (e: unknown) => ((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? String(e)).slice(0, 300);

export function checkpoint(chainId: number, b: { number: bigint | null; hash: Hex | null; timestamp: bigint }): BscCheckpoint {
  if (b.number === null || b.hash === null) throw new Error("the node returned a pending block");
  return { chainId, blockNumber: Number(b.number), blockHash: lower(b.hash), timestamp: Number(b.timestamp) };
}

/** The launch transaction: receipt, transaction, block. At most 3 node calls. Stable: cache it by block hash. */
export async function captureLaunch(client: PublicClient, p: { chainId: number; launchTx: string }): Promise<LaunchCapture> {
  const hash = p.launchTx as Hex;
  const [r, t] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
  // by number, not by the receipt's hash: this is what the chain calls that block now
  const b = await client.getBlock({ blockNumber: r.blockNumber });
  const logs: RawLog[] = r.logs.map((l) => ({ address: lower(l.address), topics: l.topics.map(lower), data: lower(l.data), logIndex: l.logIndex }));
  const receipt: RawReceipt = {
    transactionHash: lower(r.transactionHash),
    status: r.status,
    blockNumber: Number(r.blockNumber),
    blockHash: lower(r.blockHash),
    transactionIndex: r.transactionIndex,
    from: lower(r.from),
    to: r.to ? lower(r.to) : null,
    logs,
  };
  const tx: RawTx = { hash: lower(t.hash), from: lower(t.from), to: t.to ? lower(t.to) : null, input: lower(t.input), value: t.value.toString() };
  return { receipt, tx, block: checkpoint(p.chainId, b) };
}

/** Runtime code of the given addresses at the latest block. One node call each (plus one for the block). */
export async function captureCode(client: PublicClient, p: { chainId: number; addresses: string[] }): Promise<CodeCapture[]> {
  const head = checkpoint(p.chainId, await client.getBlock({ blockTag: "latest" }));
  const unique = [...new Set(p.addresses.map(lower))];
  const codes = await Promise.all(unique.map((a) => client.getCode({ address: getAddress(a), blockNumber: BigInt(head.blockNumber) })));
  return unique.map((address, i) => ({ address, code: lower(codes[i] ?? "0x"), at: head }));
}

interface Planned {
  path: string;
  target: string;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
}

export async function aggregate(client: PublicClient, blockNumber: bigint, calls: Planned[]): Promise<{ values: Map<string, unknown>; failed: Record<string, string> }> {
  const values = new Map<string, unknown>();
  const failed: Record<string, string> = {};
  const data = encodeFunctionData({
    abi: multicall3Abi,
    functionName: "aggregate3",
    args: [calls.map((c) => ({ target: getAddress(c.target), allowFailure: true, callData: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args as unknown[] }) }))],
  });
  let out: readonly { success: boolean; returnData: Hex }[];
  try {
    const res = await client.call({ to: MULTICALL3, data, blockNumber });
    if (!res.data) throw new Error("empty answer from Multicall3");
    out = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: res.data });
  } catch (e) {
    for (const c of calls) failed[c.path] = `multicall failed: ${errText(e)}`;
    return { values, failed };
  }
  calls.forEach((c, i) => {
    const r = out[i];
    if (!r || !r.success) {
      failed[c.path] = `call reverted: ${c.functionName} on ${lower(c.target)}`;
      return;
    }
    if (r.returnData === "0x") {
      failed[c.path] = `no data returned: ${c.functionName} on ${lower(c.target)} (no such function, or no code)`;
      return;
    }
    try {
      values.set(c.path, decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: r.returnData }));
    } catch (e) {
      failed[c.path] = `could not decode ${c.functionName}: ${errText(e)}`;
    }
  });
  return { values, failed };
}

/**
 * Every current read of StateCapture at one block: one block lookup and one multicall.
 *
 * Reads that do not exist on the coin's set are left `null` WITHOUT an entry in `failed` (set 1 has no hook
 * owner, referral share, sitter routers or `quoteOf`; set 2's hook has no single `launchpad()`).
 */
export async function captureState(
  client: PublicClient,
  p: { network: NetworkInfo; token: string; set: SetAddresses; poolId: string; tickLower: number; tickUpper: number },
): Promise<StateCapture> {
  const head = checkpoint(p.network.chainId, await client.getBlock({ blockTag: "latest" }));
  const s = p.set;
  const v2 = s.contractSet === 2;
  const token = lower(p.token);
  const tokenAbi = (v2 ? runeTokenV2Abi : runeTokenAbi) as Abi;
  const hookAbi = (v2 ? bnbenchHookV2Abi : bnbenchHookAbi) as Abi;
  const padAbi = (v2 ? runeLaunchpadV2Abi : runeLaunchpadAbi) as Abi;
  const vaultAbi = (v2 ? feeVaultV2Abi : feeVaultAbi) as Abi;
  const routerAbi = (v2 ? bnbenchRouterV2Abi : bnbenchRouterAbi) as Abi;
  const bridgeAbi = runeBridgeAbi as Abi;
  const pmAbi = poolManagerReadAbi as unknown as Abi;

  const calls: Planned[] = [];
  const add = (path: string, target: string, abi: Abi, functionName: string, args: readonly unknown[] = []) => calls.push({ path, target, abi, functionName, args });
  const tk = getAddress(token);

  add("token.name", token, tokenAbi, "name");
  add("token.symbol", token, tokenAbi, "symbol");
  add("token.decimals", token, tokenAbi, "decimals");
  add("token.totalSupply", token, tokenAbi, "totalSupply");
  add("token.launchpad", token, tokenAbi, "launchpad");
  add("token.balanceOfBridge", token, tokenAbi, "balanceOf", [getAddress(s.bridge)]);
  add("token.balanceOfLaunchpad", token, tokenAbi, "balanceOf", [getAddress(s.launchpad)]);
  add("token.balanceOfPoolManager", token, tokenAbi, "balanceOf", [getAddress(s.poolManager)]);

  add("poolConfig", s.hook, hookAbi, "poolConfig", [p.poolId]);
  add("hook.feeVault", s.hook, hookAbi, "feeVault");
  add("hook.poolManager", s.hook, hookAbi, "poolManager");
  if (v2) {
    add("hook.launchpadListed", s.hook, hookAbi, "isLaunchpad", [getAddress(s.launchpad)]);
    add("hook.owner", s.hook, hookAbi, "owner");
    add("hook.referralShareBps", s.hook, hookAbi, "referralShareBps");
    add("hook.routerIsSitter", s.hook, hookAbi, "isSitterRouter", [getAddress(s.router)]);
  } else {
    add("hook.launchpad", s.hook, hookAbi, "launchpad");
  }

  add("launchpad.coin", s.launchpad, padAbi, "coins", [tk]);
  add("launchpad.owner", s.launchpad, padAbi, "owner");
  add("launchpad.pendingOwner", s.launchpad, padAbi, "pendingOwner");
  add("launchpad.ticketSigner", s.launchpad, padAbi, "ticketSigner");
  add("launchpad.etchTreasury", s.launchpad, padAbi, "etchTreasury");
  add("launchpad.hook", s.launchpad, padAbi, "hook");
  add("launchpad.poolManager", s.launchpad, padAbi, "poolManager");

  add("feeVault.creatorOf", s.feeVault, vaultAbi, "creatorOf", [tk]);
  if (v2) add("feeVault.quoteOf", s.feeVault, vaultAbi, "quoteOf", [tk]);
  add("feeVault.creatorAccrued", s.feeVault, vaultAbi, "creatorAccrued", [tk]);
  add("feeVault.creatorClaimed", s.feeVault, vaultAbi, "creatorClaimed", [tk]);
  add("feeVault.route", s.feeVault, vaultAbi, "routeOf", [tk]);
  add("feeVault.owner", s.feeVault, vaultAbi, "owner");
  add("feeVault.protocolReceiver", s.feeVault, vaultAbi, "protocolReceiver");
  add("feeVault.hook", s.feeVault, vaultAbi, "hook");

  add("pool.slot0", s.poolManager, pmAbi, "extsload", [poolStateSlot(p.poolId)]);
  add("pool.liquidity", s.poolManager, pmAbi, "extsload", [poolLiquiditySlot(p.poolId)]);
  add("pool.positionLiquidity", s.poolManager, pmAbi, "extsload", [
    positionSlot(p.poolId, positionKey(s.launchpad, p.tickLower, p.tickUpper, "0x" + "00".repeat(32))),
  ]);
  add("pool.deadClaim", s.poolManager, pmAbi, "balanceOf", [getAddress(DEAD), currencyId(token)]);

  add("bridge.coin", s.bridge, bridgeAbi, "coins", [tk]);
  add("bridge.stats", s.bridge, bridgeAbi, "stats", [tk]);
  add("bridge.limits", s.bridge, bridgeAbi, "limits", [tk]);
  add("bridge.owner", s.bridge, bridgeAbi, "owner");
  add("bridge.pendingOwner", s.bridge, bridgeAbi, "pendingOwner");
  add("bridge.attester", s.bridge, bridgeAbi, "attester");
  add("bridge.guardian", s.bridge, bridgeAbi, "guardian");
  add("bridge.paused", s.bridge, bridgeAbi, "paused");
  add("bridge.withdrawalFee", s.bridge, bridgeAbi, "withdrawalFee");
  add("bridge.feeReceiver", s.bridge, bridgeAbi, "feeReceiver");

  add("router.owner", s.router, routerAbi, "owner");

  const { values, failed } = await aggregate(client, BigInt(head.blockNumber), calls);
  const get = <T>(path: string): T | null => (values.has(path) ? (values.get(path) as T) : null);
  const addr = (path: string) => {
    const v = get<string>(path);
    return v === null ? null : lower(v);
  };
  const str = (path: string) => {
    const v = get<bigint>(path);
    return v === null ? null : v.toString();
  };
  const num = (path: string) => {
    const v = get<bigint | number>(path);
    return v === null ? null : Number(v);
  };
  // a multi-value return decodes to an array, a struct return to an object: accept both
  const field = <T>(v: unknown, name: string, index: number): T => (Array.isArray(v) ? (v[index] as T) : ((v as Record<string, unknown>)[name] as T));

  const pc = get<Record<string, unknown>>("poolConfig");
  const coin = get<unknown>("launchpad.coin");
  const bcoin = get<unknown>("bridge.coin");
  const stats = get<unknown>("bridge.stats");
  const limits = get<unknown>("bridge.limits");
  const route = get<readonly { recipient: string; bps: number }[]>("feeVault.route");
  const slot0 = get<Hex>("pool.slot0");
  const liq = get<Hex>("pool.liquidity");
  const posLiq = get<Hex>("pool.positionLiquidity");
  const s0 = slot0 ? decodeSlot0(slot0) : null;
  const low128 = (w: Hex) => (BigInt(w) & ((1n << 128n) - 1n)).toString();

  return {
    head,
    token: {
      name: get<string>("token.name"),
      symbol: get<string>("token.symbol"),
      decimals: num("token.decimals"),
      totalSupply: str("token.totalSupply"),
      launchpad: addr("token.launchpad"),
      balanceOfBridge: str("token.balanceOfBridge"),
      balanceOfLaunchpad: str("token.balanceOfLaunchpad"),
      balanceOfPoolManager: str("token.balanceOfPoolManager"),
    },
    poolConfig: pc
      ? {
          token: lower(pc.token as string),
          creatorFeeBps: Number(pc.creatorFeeBps),
          buybackShareBps: v2 ? Number(pc.buybackShareBps) : null,
          sitterDiscountBps: v2 ? Number(pc.sitterDiscountBps) : null,
          sniperFeeBps: Number(pc.sniperFeeBps),
          sniperDuration: Number(pc.sniperDuration),
          launchpad: v2 ? lower(pc.launchpad as string) : null,
          launchedAt: Number(pc.launchedAt),
          startSqrtPriceX96: (pc.startSqrtPriceX96 as bigint).toString(),
          buyback: v2 ? null : Boolean(pc.buyback),
        }
      : null,
    hook: {
      launchpad: v2 ? null : addr("hook.launchpad"),
      launchpadListed: v2 ? get<boolean>("hook.launchpadListed") : null,
      owner: v2 ? addr("hook.owner") : null,
      referralShareBps: v2 ? num("hook.referralShareBps") : null,
      routerIsSitter: v2 ? get<boolean>("hook.routerIsSitter") : null,
      feeVault: addr("hook.feeVault"),
      poolManager: addr("hook.poolManager"),
    },
    launchpad: {
      coin: coin
        ? v2
          ? {
              creator: lower(field<string>(coin, "creator", 0)),
              quote: lower(field<string>(coin, "quote", 1)),
              poolId: lower(field<string>(coin, "poolId", 2)),
              liquidity: field<bigint>(coin, "liquidity", 3).toString(),
              tickLower: Number(field<number>(coin, "tickLower", 4)),
              tickUpper: Number(field<number>(coin, "tickUpper", 5)),
            }
          : {
              creator: lower(field<string>(coin, "creator", 0)),
              quote: null,
              poolId: lower(field<string>(coin, "poolId", 1)),
              liquidity: field<bigint>(coin, "liquidity", 2).toString(),
              tickLower: Number(field<number>(coin, "tickLower", 3)),
              tickUpper: Number(field<number>(coin, "tickUpper", 4)),
            }
        : null,
      owner: addr("launchpad.owner"),
      pendingOwner: addr("launchpad.pendingOwner"),
      ticketSigner: addr("launchpad.ticketSigner"),
      etchTreasury: addr("launchpad.etchTreasury"),
      hook: addr("launchpad.hook"),
      poolManager: addr("launchpad.poolManager"),
    },
    feeVault: {
      creatorOf: addr("feeVault.creatorOf"),
      quoteOf: v2 ? addr("feeVault.quoteOf") : null,
      creatorAccrued: str("feeVault.creatorAccrued"),
      creatorClaimed: str("feeVault.creatorClaimed"),
      route: route ? route.map((r) => ({ recipient: lower(r.recipient), bps: Number(r.bps) })) : null,
      owner: addr("feeVault.owner"),
      protocolReceiver: addr("feeVault.protocolReceiver"),
      hook: addr("feeVault.hook"),
    },
    pool: {
      sqrtPriceX96: s0 ? s0.sqrtPriceX96.toString() : null,
      tick: s0 ? s0.tick : null,
      liquidity: liq ? low128(liq) : null,
      positionLiquidity: posLiq ? low128(posLiq) : null,
      deadClaim: str("pool.deadClaim"),
    },
    bridge: {
      coin: bcoin
        ? {
            registered: Boolean(field<boolean>(bcoin, "registered", 0)),
            enabled: Boolean(field<boolean>(bcoin, "enabled", 1)),
            runeBlock: Number(field<bigint>(bcoin, "runeBlock", 2)),
            runeTx: Number(field<number>(bcoin, "runeTx", 3)),
            unitScale: field<bigint>(bcoin, "unitScale", 4).toString(),
            nextSeq: Number(field<bigint>(bcoin, "nextSeq", 5)),
          }
        : null,
      stats: stats
        ? {
            locked: field<bigint>(stats, "locked", 0).toString(),
            sent: field<bigint>(stats, "sent", 1).toString(),
            refunded: field<bigint>(stats, "refunded", 2).toString(),
            released: field<bigint>(stats, "released", 3).toString(),
            pending: field<bigint>(stats, "pending", 4).toString(),
          }
        : null,
      limits: limits ? { minWithdrawal: field<bigint>(limits, "minWithdrawal", 0).toString(), dailyReleaseCap: field<bigint>(limits, "dailyReleaseCap", 1).toString() } : null,
      owner: addr("bridge.owner"),
      pendingOwner: addr("bridge.pendingOwner"),
      attester: addr("bridge.attester"),
      guardian: addr("bridge.guardian"),
      paused: get<boolean>("bridge.paused"),
      withdrawalFee: str("bridge.withdrawalFee"),
      feeReceiver: addr("bridge.feeReceiver"),
    },
    router: { owner: addr("router.owner") },
    failed,
  };
}

/** EIP-1967 slots: keccak256("eip1967.proxy.implementation") - 1 and keccak256("eip1967.proxy.admin") - 1. */
const eip1967 = (label: string): Hex => toHex(BigInt(keccak256(stringToHex(label))) - 1n, { size: 32 });
export const SLOT_IMPLEMENTATION = eip1967("eip1967.proxy.implementation");
export const SLOT_ADMIN = eip1967("eip1967.proxy.admin");

export const slotAddress = (word: Hex | undefined): string | null => {
  if (!word) return null;
  const v = BigInt(word);
  if (v === 0n || v >> 160n !== 0n) return null;
  return "0x" + v.toString(16).padStart(40, "0");
};

/**
 * What any BEP-20 answers, for a token that is not a BNBench launch. Block, one multicall, the code and the
 * EIP-1967 implementation slot: 4 node calls; a fifth (the admin slot) only when the token is such a proxy.
 * Observations only. A call that fails leaves `null`: it does not show the token lacks an owner or a proxy.
 */
export async function captureBasics(client: PublicClient, p: { network: NetworkInfo; token: string }): Promise<UnsupportedReport["basics"]> {
  const head = checkpoint(p.network.chainId, await client.getBlock({ blockTag: "latest" }));
  const blockNumber = BigInt(head.blockNumber);
  const address = getAddress(p.token);
  const abi = basicsAbi as unknown as Abi;
  const [code, impl, agg] = await Promise.all([
    client.getCode({ address, blockNumber }),
    client.getStorageAt({ address, slot: SLOT_IMPLEMENTATION, blockNumber }).catch(() => undefined),
    aggregate(
      client,
      blockNumber,
      ["name", "symbol", "decimals", "totalSupply", "owner"].map((f) => ({ path: f, target: address, abi, functionName: f, args: [] })),
    ),
  ]);
  const hasCode = Boolean(code && code !== "0x");
  const proxyImplementation = slotAddress(impl);
  const proxyAdmin = proxyImplementation ? slotAddress(await client.getStorageAt({ address, slot: SLOT_ADMIN, blockNumber }).catch(() => undefined)) : null;
  const v = agg.values;
  return {
    asOf: head,
    codeHash: hasCode ? keccak256(code as Hex) : null,
    name: hasCode && v.has("name") ? (v.get("name") as string) : null,
    symbol: hasCode && v.has("symbol") ? (v.get("symbol") as string) : null,
    decimals: hasCode && v.has("decimals") ? Number(v.get("decimals")) : null,
    totalSupply: hasCode && v.has("totalSupply") ? (v.get("totalSupply") as bigint).toString() : null,
    owner: hasCode && v.has("owner") ? lower(v.get("owner") as string) : null,
    proxyImplementation,
    proxyAdmin,
  };
}
