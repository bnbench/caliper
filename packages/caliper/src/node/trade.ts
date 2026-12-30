/**
 * Reads everything one trade receipt needs from a node.
 *
 * Node calls, at most five per trade, made once and then cached by the caller for good:
 *   1. eth_getTransactionReceipt
 *   2. eth_getTransactionByHash
 *   3. eth_getBlockByNumber for the receipt's block (its time, and its hash now: the reorg check)
 *   and only when the transaction sells a second-set coin or names a referrer:
 *   4. one multicall at the block BEFORE (referrers' share, trusted routers, the seller's seat and balance);
 *      a node without archive state refuses it, and the dependent fields stay null
 *   5. eth_getLogs over that single block, to see whether anything changed those values earlier in it
 */
import { decodeEventLog, type Abi, type PublicClient } from "viem";
import { bnbenchHookAbi, bnbenchHookV2Abi, feeVaultV2Abi, runeTokenV2Abi } from "../abis.js";
import { erc20Events, poolManagerEvents, ZERO } from "../abi.js";
import type { RawLog, RawReceipt, RawTx, SetAddresses, TradeCapture } from "../capture.js";
import type { BscCheckpoint, NetworkInfo } from "../types.js";

/** Terms of a pool, as `TradeCapture.pools` wants them. The caller supplies them from each coin's cached launch capture. */
export type PoolLookup = (token: string) => Promise<TradeCapture["pools"][string] | null>;

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

const lc = (s: unknown) => String(s).toLowerCase();

export const toRawLog = (l: { address: string; topics: readonly string[]; data: string; logIndex: number | null }): RawLog => ({
  address: l.address.toLowerCase(),
  topics: [...l.topics],
  data: l.data,
  logIndex: Number(l.logIndex ?? 0),
});

export function toRawReceipt(r: {
  transactionHash: string;
  status: string;
  blockNumber: bigint;
  blockHash: string;
  transactionIndex: number;
  from: string;
  to: string | null;
  logs: readonly { address: string; topics: readonly string[]; data: string; logIndex: number | null }[];
}): RawReceipt {
  return {
    transactionHash: r.transactionHash.toLowerCase(),
    status: r.status === "success" ? "success" : "reverted",
    blockNumber: Number(r.blockNumber),
    blockHash: r.blockHash.toLowerCase(),
    transactionIndex: r.transactionIndex,
    from: r.from.toLowerCase(),
    to: r.to ? r.to.toLowerCase() : null,
    logs: r.logs.map(toRawLog),
  };
}

export const toRawTx = (t: { hash: string; from: string; to: string | null; input: string; value: bigint }): RawTx => ({
  hash: t.hash.toLowerCase(),
  from: t.from.toLowerCase(),
  to: t.to ? t.to.toLowerCase() : null,
  input: t.input,
  value: t.value.toString(),
});

function tryDecode(abi: Abi, log: RawLog): { name: string; args: Record<string, unknown> } | null {
  try {
    const d = decodeEventLog({ abi, data: log.data as `0x${string}`, topics: log.topics as [`0x${string}`, ...`0x${string}`[]], strict: true });
    return { name: String(d.eventName), args: (d.args ?? {}) as unknown as Record<string, unknown> };
  } catch {
    return null;
  }
}

export async function captureTrade(
  client: PublicClient,
  p: { network: NetworkInfo; txHash: string; sets: SetAddresses[]; pool: PoolLookup; now?: number },
): Promise<TradeCapture> {
  const hash = p.txHash as `0x${string}`;
  const [rcpt, tx] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
  const blk = await client.getBlock({ blockNumber: rcpt.blockNumber });
  const receipt = toRawReceipt(rcpt);
  const block: BscCheckpoint = {
    chainId: p.network.chainId,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    timestamp: Number(blk.timestamp),
  };

  // The BNBench trades in this transaction, and what the second-set ones need from the block before.
  const pools: TradeCapture["pools"] = {};
  const routers = new Set<string>();
  const sellers = new Set<string>(); // "token:seller"
  let needHistory = false;
  const set2 = p.sets.find((s) => s.contractSet === 2) ?? null;
  for (const log of receipt.logs) {
    const set = p.sets.find((s) => s.hook === log.address);
    if (!set) continue;
    const d = tryDecode((set.contractSet === 1 ? bnbenchHookAbi : bnbenchHookV2Abi) as Abi, log);
    if (!d || d.name !== "Trade") continue;
    const token = lc(d.args.token);
    if (!pools[token]) {
      const terms = await p.pool(token);
      if (terms) pools[token] = terms;
    }
    if (set.contractSet !== 2) continue;
    const terms = pools[token];
    const isBuy = Boolean(d.args.isBuy);
    if (!isBuy && terms && terms.sitterDiscountBps > 0) {
      needHistory = true;
      for (const l of receipt.logs) {
        if (l.address === set.poolManager) {
          const s = tryDecode(poolManagerEvents as unknown as Abi, l);
          if (s?.name === "Swap" && lc(s.args.id) === terms.poolId.toLowerCase() && lc(s.args.sender) !== set.hook) routers.add(lc(s.args.sender));
        } else if (l.address === token) {
          const t = tryDecode(erc20Events as unknown as Abi, l);
          if (t && lc(t.args.to) === set.poolManager && lc(t.args.from) !== ZERO) sellers.add(`${token}:${lc(t.args.from)}`);
        }
      }
    }
  }
  // A referrer was credited: the share in force is needed.
  if (set2) {
    for (const log of receipt.logs) {
      if (log.address !== set2.feeVault) continue;
      const d = tryDecode(feeVaultV2Abi as Abi, log);
      if (d?.name === "Accrued" && lc(d.args.referrer) !== ZERO) needHistory = true;
    }
  }

  const history: TradeCapture["history"] = {
    atBlock: receipt.blockNumber - 1,
    referralShareBps: null,
    sitterRouters: {},
    seats: {},
    changedEarlierInBlock: null,
    failed: {},
  };
  if (needHistory && set2) {
    const hook = set2.hook as `0x${string}`;
    const routerList = [...routers];
    const sellerList = [...sellers].map((k) => k.split(":") as [string, string]);
    try {
      const res = await client.multicall({
        allowFailure: true,
        multicallAddress: MULTICALL3,
        blockNumber: BigInt(history.atBlock),
        contracts: [
          { address: hook, abi: bnbenchHookV2Abi as Abi, functionName: "referralShareBps", args: [] as string[] },
          ...routerList.map((r) => ({ address: hook, abi: bnbenchHookV2Abi as Abi, functionName: "isSitterRouter", args: [r] })),
          ...sellerList.flatMap(([token, seller]) => [
            { address: token as `0x${string}`, abi: runeTokenV2Abi as Abi, functionName: "seatedSince", args: [seller] },
            { address: token as `0x${string}`, abi: runeTokenV2Abi as Abi, functionName: "balanceOf", args: [seller] },
          ]),
        ],
      });
      const at = (i: number, name: string) => {
        const r = res[i];
        if (!r || r.status !== "success") {
          history.failed[name] = r?.error ? String((r.error as Error).message).slice(0, 200) : "no answer";
          return null;
        }
        return r.result as unknown;
      };
      const share = at(0, "referralShareBps");
      history.referralShareBps = share === null ? null : Number(share);
      routerList.forEach((r, i) => {
        const v = at(1 + i, `isSitterRouter(${r})`);
        history.sitterRouters[r] = v === null ? null : Boolean(v);
      });
      sellerList.forEach(([token, seller], i) => {
        const since = at(1 + routerList.length + 2 * i, `seatedSince(${seller})`);
        const bal = at(2 + routerList.length + 2 * i, `balanceOf(${seller})`);
        history.seats[`${token}:${seller}`] = { seatedSince: since === null ? null : Number(since), balance: bal === null ? null : (bal as bigint).toString() };
      });
    } catch (e) {
      history.failed.multicall = String((e as Error).message).slice(0, 300);
      for (const r of routerList) history.sitterRouters[r] = null;
      for (const [token, seller] of sellerList) history.seats[`${token}:${seller}`] = { seatedSince: null, balance: null };
    }
    // Did anything in this block, before this transaction's trade, change what was just read?
    try {
      const watch = [hook, ...new Set(sellerList.map(([t]) => t))] as `0x${string}`[];
      const logs = await client.getLogs({ address: watch, fromBlock: rcpt.blockNumber, toBlock: rcpt.blockNumber });
      const sellerOf = new Map<string, Set<string>>();
      for (const [t, s] of sellerList) sellerOf.set(t, (sellerOf.get(t) ?? new Set()).add(s));
      const firstTrade = Math.min(...receipt.logs.filter((l) => l.address === set2.hook).map((l) => l.logIndex), Number.MAX_SAFE_INTEGER);
      let changed = false;
      for (const l of logs) {
        const earlier = Number(l.transactionIndex) < receipt.transactionIndex || (Number(l.transactionIndex) === receipt.transactionIndex && Number(l.logIndex) < firstTrade);
        if (!earlier) continue;
        const raw = toRawLog(l);
        if (raw.address === set2.hook) {
          const d = tryDecode(bnbenchHookV2Abi as Abi, raw);
          if (d && (d.name === "ReferralShareSet" || d.name === "SitterRouterSet")) changed = true;
        } else {
          const d = tryDecode(erc20Events as unknown as Abi, raw);
          const who = sellerOf.get(raw.address);
          if (d && who && (who.has(lc(d.args.from)) || who.has(lc(d.args.to)))) changed = true;
        }
      }
      history.changedEarlierInBlock = changed;
    } catch (e) {
      history.failed.getLogs = String((e as Error).message).slice(0, 300);
    }
  } else {
    history.changedEarlierInBlock = false;
  }

  return {
    schema: "caliper-trade-capture/1",
    network: p.network,
    receipt,
    tx: toRawTx(tx),
    block,
    canonicalHash: blk.hash.toLowerCase(),
    sets: p.sets,
    pools,
    history,
    capturedAt: p.now ?? Math.floor(Date.now() / 1000),
  };
}
