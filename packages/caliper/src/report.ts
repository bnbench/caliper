/**
 * Assembles a coin's report from one capture. Pure: the same capture always
 * gives the same report and the same digest, so anyone holding the capture can rebuild and compare it.
 */
import type { CoinCapture } from "./capture.js";
import { digestOf } from "./canonical.js";
import { amount, mkCheck, sortChecks, summarize, vAmount } from "./check.js";
import { buildLaunchSection } from "./launch.js";
import { buildProofSection } from "./proofs.js";
import { buildReserveSection } from "./reserves.js";
import { RULESETS } from "./rules.js";
import type { Check, Freshness, CaliperReport } from "./types.js";

/** BSC head older than this when the report is built: every "today" reading is marked stale. */
export const HEAD_STALE_SECONDS = 300;
/** The BSC indexer may trail the head by this many blocks before its sums are called stale. */
export const INDEX_LAG_BLOCKS = 400;

export function buildReport(c: CoinCapture): CaliperReport {
  const set = c.set.contractSet;
  const head = c.state.head;
  const headAge = c.capturedAt - head.timestamp;
  const tip = c.index.bitcoin.tip;
  const asOf: Freshness = {
    bsc: head,
    ...(tip ? { btc: { network: c.index.bitcoin.network, height: tip.height, blockHash: tip.blockHash, seenAt: tip.seenAt } } : {}),
    stale: headAge > HEAD_STALE_SECONDS,
    ...(headAge > HEAD_STALE_SECONDS ? { staleReason: `BNB Chain data is ${Math.round(headAge / 60)} minutes old.` } : {}),
  };

  const launch = buildLaunchSection(c);
  const reserve = buildReserveSection(c);
  const proof = buildProofSection(c, launch.contracts, set, asOf);

  // ---- fee accounting for the whole coin at the head block: credited versus paid out, and the buyback lock
  const quote = (launch.pool?.quote ?? c.index.coin.quote ?? c.set.btcb).toLowerCase();
  const quoteSymbol = launch.pool?.quoteSymbol ?? c.index.coin.quoteSymbol ?? "BTCB";
  const v = c.state.feeVault;
  const feeChecks: Check[] = [];
  const callRef = (address: string, call: string) => ({ kind: "bsc_call" as const, chainId: head.chainId, address, call, blockNumber: head.blockNumber, blockHash: head.blockHash });
  feeChecks.push(
    mkCheck({
      id: "fees.claimed_within_allocated",
      section: "trade",
      claim: "The creator has been paid no more than the fee vault credited",
      method: "onchain",
      result: v.creatorAccrued === null || v.creatorClaimed === null ? "unknown" : BigInt(v.creatorClaimed) <= BigInt(v.creatorAccrued) ? "pass" : "mismatch",
      reason: v.creatorAccrued === null || v.creatorClaimed === null ? `The fee vault could not be read: ${c.state.failed["feeVault.creatorAccrued"] ?? c.state.failed["feeVault.creatorClaimed"] ?? "no answer"}.` : undefined,
      reasonCode: v.creatorAccrued === null || v.creatorClaimed === null ? "read_failed" : undefined,
      expected: v.creatorAccrued === null ? undefined : vAmount(amount(v.creatorAccrued, quote, 18, quoteSymbol)),
      observed: v.creatorClaimed === null ? undefined : vAmount(amount(v.creatorClaimed, quote, 18, quoteSymbol)),
      assumptions: ["Amount allocated is what trades credited to the creator; amount claimed is what has been paid out. They differ until someone triggers the payout."],
      scope: "Two counters of the fee vault at one block. It does not show who received a payout: a creator can hand the fee right to another address or route it to up to ten.",
      freshness: asOf,
      sources: [callRef(c.set.feeVault, `creatorAccrued(${c.token})`), callRef(c.set.feeVault, `creatorClaimed(${c.token})`)],
      inputs: { accrued: v.creatorAccrued, claimed: v.creatorClaimed, head: head.blockHash },
    }),
  );
  const dead = c.state.pool.deadClaim;
  const indexed = /^\d+$/.test(String(c.index.coin.lockedByBuyback)) ? BigInt(c.index.coin.lockedByBuyback) : null;
  const cursor = c.index.bitcoin.bscCursor;
  const lag = cursor ? head.blockNumber - cursor.block : null;
  const indexFresh = lag !== null && lag <= INDEX_LAG_BLOCKS;
  const lockFresh: Freshness = indexFresh ? asOf : { ...asOf, stale: true, staleReason: lag === null ? "BNBench's indexer position is not known." : `BNBench's indexer is ${lag} blocks behind the chain.` };
  feeChecks.push(
    mkCheck({
      id: "fees.buyback_locked",
      section: "trade",
      claim: "The coins bought back are locked as the dead address's claim in the PoolManager",
      method: "reconciled",
      result: dead === null || indexed === null ? "unknown" : !indexFresh ? "unknown" : BigInt(dead) >= indexed ? "pass" : "mismatch",
      reason:
        dead === null
          ? `The claim could not be read: ${c.state.failed["pool.deadClaim"] ?? "no answer"}.`
          : indexed === null
            ? "BNBench's index gave no whole number for the coins bought back."
            : !indexFresh
            ? `${lockFresh.staleReason} The two numbers are not from the same moment.`
            : BigInt(dead) < indexed
              ? `The dead address's claim is ${indexed - BigInt(dead)} raw units below the coins bought back.`
              : undefined,
      reasonCode: dead === null ? "read_failed" : indexed === null ? "index_unreadable" : !indexFresh ? "index_stale" : dead !== null && BigInt(dead) < indexed ? "claim_below_bought" : undefined,
      expected: vAmount(amount(c.index.coin.lockedByBuyback, c.token, 18, c.index.coin.symbol)),
      observed: dead === null ? undefined : vAmount(amount(dead, c.token, 18, c.index.coin.symbol)),
      assumptions: ["Nobody holds the key of the dead address, and a PoolManager claim can only be moved by its owner."],
      scope: "The sum of the hook's Buyback events as BNBench indexed them, against the claim balance read on chain. The claim may be larger: anyone can send a claim to the dead address. The coins stay in the total supply; a wallet balance of the dead address does not show them.",
      freshness: lockFresh,
      sources: [callRef(c.set.poolManager, `balanceOf(0x000000000000000000000000000000000000dead, ${c.token})`), { kind: "bnbench_index", table: "coins.locked_by_buyback", note: "Sum of indexed Buyback events" }],
      inputs: { dead, indexed: c.index.coin.lockedByBuyback, head: head.blockHash, cursor: cursor?.block ?? null },
    }),
  );

  const checks = sortChecks([...launch.checks, ...feeChecks, ...reserve.checks, ...proof.checks]);
  const body: Omit<CaliperReport, "generatedAt" | "digest"> = {
    schema: "caliper-report/1",
    rulesetId: RULESETS[set],
    network: c.network,
    coin: launch.coin,
    pool: launch.pool,
    contracts: launch.contracts,
    powers: launch.powers,
    reserves: reserve.reserves,
    proofs: { ...proof.proofs, notProved: c.evidence?.notProved ?? [] },
    fees: {
      quote,
      creatorAccrued: v.creatorAccrued,
      creatorClaimed: v.creatorClaimed,
      creatorReceiver: v.creatorOf,
      lockedByBuyback: dead,
    },
    checks,
    summary: summarize(checks),
    asOf,
  };
  return { ...body, generatedAt: c.capturedAt, digest: digestOf(body) };
}
