/**
 * A pool's terms read straight from the chain, for the command-line recheck (the API uses each coin's
 * cached launch capture instead). Two multicalls: the launchpads' `coins(token)` to find the coin's set and
 * pool id, then the hook's `poolConfig`, the vault's `creatorOf` and the two symbols.
 */
import type { Abi, PublicClient } from "viem";
import { bnbenchHookAbi, bnbenchHookV2Abi, feeVaultAbi, feeVaultV2Abi, runeLaunchpadAbi, runeLaunchpadV2Abi, runeTokenAbi } from "../abis.js";
import type { SetAddresses, TradeCapture } from "../capture.js";
import { MULTICALL3, type PoolLookup } from "./trade.js";

const ZERO32 = "0x" + "0".repeat(64);

export function chainPoolLookup(client: PublicClient, sets: SetAddresses[]): PoolLookup {
  const memo = new Map<string, Promise<TradeCapture["pools"][string] | null>>();
  const read = async (token: string): Promise<TradeCapture["pools"][string] | null> => {
    const t = token as `0x${string}`;
    const first = await client.multicall({
      allowFailure: true,
      multicallAddress: MULTICALL3,
      contracts: sets.map((s) => ({ address: s.launchpad as `0x${string}`, abi: (s.contractSet === 1 ? runeLaunchpadAbi : runeLaunchpadV2Abi) as Abi, functionName: "coins", args: [t] })),
    });
    for (let i = 0; i < sets.length; i++) {
      const set = sets[i]!;
      const r = first[i];
      if (!r || r.status !== "success") continue;
      const coin = r.result as { creator: string; poolId: string; quote?: string };
      if (!coin.poolId || coin.poolId === ZERO32) continue;
      const quote = (set.contractSet === 1 ? set.btcb : (coin.quote ?? set.btcb)).toLowerCase();
      const [cfg, creator, sym, qsym, qdec] = await client.multicall({
        allowFailure: true,
        multicallAddress: MULTICALL3,
        contracts: [
          { address: set.hook as `0x${string}`, abi: (set.contractSet === 1 ? bnbenchHookAbi : bnbenchHookV2Abi) as Abi, functionName: "poolConfig", args: [coin.poolId] },
          { address: set.feeVault as `0x${string}`, abi: (set.contractSet === 1 ? feeVaultAbi : feeVaultV2Abi) as Abi, functionName: "creatorOf", args: [t] },
          { address: t, abi: runeTokenAbi as Abi, functionName: "symbol" },
          { address: quote as `0x${string}`, abi: runeTokenAbi as Abi, functionName: "symbol" },
          { address: quote as `0x${string}`, abi: runeTokenAbi as Abi, functionName: "decimals" },
        ],
      });
      if (!cfg || cfg.status !== "success") return null;
      const c = cfg.result as {
        creatorFeeBps: number;
        buybackShareBps?: number;
        sitterDiscountBps?: number;
        sniperFeeBps: number;
        sniperDuration: number;
        launchedAt: number | bigint;
        launchpad?: string;
        buyback?: boolean;
      };
      return {
        contractSet: set.contractSet,
        poolId: coin.poolId.toLowerCase(),
        quote,
        quoteSymbol: qsym?.status === "success" ? String(qsym.result) : "quote",
        quoteDecimals: qdec?.status === "success" ? Number(qdec.result) : 18,
        symbol: sym?.status === "success" ? String(sym.result) : "coin",
        creatorFeeBps: Number(c.creatorFeeBps),
        buybackShareBps: set.contractSet === 1 ? (c.buyback ? 10_000 : 0) : Number(c.buybackShareBps ?? 0),
        sitterDiscountBps: Number(c.sitterDiscountBps ?? 0),
        sniperFeeBps: Number(c.sniperFeeBps),
        sniperDuration: Number(c.sniperDuration),
        launchedAt: Number(c.launchedAt),
        launchpad: (set.contractSet === 1 ? set.launchpad : (c.launchpad ?? set.launchpad)).toLowerCase(),
        creator: creator?.status === "success" ? String(creator.result).toLowerCase() : null,
      };
    }
    return null;
  };
  return (token) => {
    const k = token.toLowerCase();
    let p = memo.get(k);
    if (!p) memo.set(k, (p = read(k)));
    return p;
  };
}

/** Both sets' addresses from a deployments file (contracts/deployments/<chainId>.json), lowercase. */
export function setsFromDeployment(d: {
  btcb: string;
  poolManager: string;
  hook: string;
  feeVault: string;
  launchpad: string;
  router: string;
  bridge: string;
  startBlock: number;
  v2?: { hook: string; feeVault: string; launchpad: string; router: string; startBlock: number };
}): SetAddresses[] {
  const lc = (s: string) => s.toLowerCase();
  const out: SetAddresses[] = [
    { contractSet: 1, launchpad: lc(d.launchpad), hook: lc(d.hook), feeVault: lc(d.feeVault), router: lc(d.router), bridge: lc(d.bridge), poolManager: lc(d.poolManager), btcb: lc(d.btcb), startBlock: d.startBlock },
  ];
  if (d.v2) {
    out.push({ contractSet: 2, launchpad: lc(d.v2.launchpad), hook: lc(d.v2.hook), feeVault: lc(d.v2.feeVault), router: lc(d.v2.router), bridge: lc(d.bridge), poolManager: lc(d.poolManager), btcb: lc(d.btcb), startBlock: d.v2.startBlock });
  }
  return out;
}

export const networkOf = (chainId: number) => ({ chainId, name: chainId === 56 ? "BNB Smart Chain" : chainId === 97 ? "BNB Smart Chain testnet" : `chain ${chainId}`, testnet: chainId !== 56 });
