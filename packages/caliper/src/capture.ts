/**
 * Captured public inputs.
 *
 * A report is a pure function of one capture: `buildReport(capture)`. The capture holds exactly what was
 * read (receipts, logs, contract reads at one named block, rows of BNBench's own index, reference builds)
 * so the report can be rebuilt offline and compared. Readers live in ./node; nothing in this file or in the
 * builders touches the network.
 *
 * Every field says where it came from. Three kinds of source are kept apart:
 *   chain  : a BSC node's answer (receipt, log, code, call at a block)
 *   index  : BNBench's own database. Not independent of BNBench; never enough for a pass on its own where
 *            the chain can be asked instead
 *   repo   : files of this repository (reference builds, the proof manifest)
 */
import type { BscCheckpoint, ContractSetId, NetworkInfo } from "./types.js";

export interface RawLog {
  /** Lowercase emitter. */
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
}

export interface RawReceipt {
  transactionHash: string;
  status: "success" | "reverted";
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  from: string;
  to: string | null;
  logs: RawLog[];
}

export interface RawTx {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: string;
}

/** The addresses of the coin's own contract set, from contracts/deployments/<chainId>.json. All lowercase. */
export interface SetAddresses {
  contractSet: ContractSetId;
  launchpad: string;
  hook: string;
  feeVault: string;
  router: string;
  bridge: string;
  poolManager: string;
  btcb: string;
  /** Block the set was deployed at. */
  startBlock: number;
}

/** chain: the launch transaction. Read once per coin; it never changes unless the chain reorganises. */
export interface LaunchCapture {
  receipt: RawReceipt;
  tx: RawTx;
  /** The block the receipt names, as the node reports it by number at capture time. */
  block: BscCheckpoint;
}

/** chain: runtime code of one address at a block. */
export interface CodeCapture {
  address: string;
  /** 0x-prefixed runtime bytecode; "0x" when the address has no code. */
  code: string;
  at: BscCheckpoint;
}

/** One value read by eth_call. `null` with an entry in `StateCapture.failed`: the call failed or was not made. */
export type Read<T> = T | null;

/**
 * chain: current state, every call made at `head` (one multicall at one block number).
 * Amounts are decimal strings, addresses lowercase.
 */
export interface StateCapture {
  head: BscCheckpoint;
  token: {
    name: Read<string>;
    symbol: Read<string>;
    decimals: Read<number>;
    totalSupply: Read<string>;
    /** The token's own `launchpad()` immutable. */
    launchpad: Read<string>;
    balanceOfBridge: Read<string>;
    balanceOfLaunchpad: Read<string>;
    balanceOfPoolManager: Read<string>;
  };
  /** `hook.poolConfig(poolId)`. Set 1 has no buybackShareBps / sitterDiscountBps / launchpad fields: null there. */
  poolConfig: Read<{
    token: string;
    creatorFeeBps: number;
    buybackShareBps: number | null;
    sitterDiscountBps: number | null;
    sniperFeeBps: number;
    sniperDuration: number;
    launchpad: string | null;
    launchedAt: number;
    startSqrtPriceX96: string;
    /** Set 1 only. */
    buyback: boolean | null;
  }>;
  hook: {
    /** Set 1: `launchpad()`. Set 2: `isLaunchpad(set.launchpad)` as "true"/"false" is in `launchpadListed`. */
    launchpad: Read<string>;
    launchpadListed: Read<boolean>;
    owner: Read<string>;
    referralShareBps: Read<number>;
    routerIsSitter: Read<boolean>;
    feeVault: Read<string>;
    poolManager: Read<string>;
  };
  launchpad: {
    /** `launchpad.coins(token)`. */
    coin: Read<{ creator: string; quote: string | null; poolId: string; liquidity: string; tickLower: number; tickUpper: number }>;
    owner: Read<string>;
    pendingOwner: Read<string>;
    ticketSigner: Read<string>;
    etchTreasury: Read<string>;
    hook: Read<string>;
    poolManager: Read<string>;
  };
  feeVault: {
    creatorOf: Read<string>;
    quoteOf: Read<string>;
    creatorAccrued: Read<string>;
    creatorClaimed: Read<string>;
    route: Read<{ recipient: string; bps: number }[]>;
    owner: Read<string>;
    protocolReceiver: Read<string>;
    hook: Read<string>;
  };
  /** PoolManager storage of the coin's pool, read with `extsload`. */
  pool: {
    sqrtPriceX96: Read<string>;
    tick: Read<number>;
    liquidity: Read<string>;
    /** Liquidity of the launchpad's position (owner launchpad, launch range, salt 0). */
    positionLiquidity: Read<string>;
    /** Coins held as the dead address's ERC-6909 claim: `balanceOf(0x…dEaD, uint160(token))`. */
    deadClaim: Read<string>;
  };
  bridge: {
    coin: Read<{ registered: boolean; enabled: boolean; runeBlock: number; runeTx: number; unitScale: string; nextSeq: number }>;
    stats: Read<{ locked: string; sent: string; refunded: string; released: string; pending: string }>;
    limits: Read<{ minWithdrawal: string; dailyReleaseCap: string }>;
    owner: Read<string>;
    pendingOwner: Read<string>;
    attester: Read<string>;
    guardian: Read<string>;
    paused: Read<boolean>;
    withdrawalFee: Read<string>;
    feeReceiver: Read<string>;
  };
  router: { owner: Read<string> };
  /** Reads that failed, by dotted path (`bridge.stats`), with the node's error text. */
  failed: Record<string, string>;
}

/** index: what the coin's page shows, from BNBench's database. */
export interface IndexCoin {
  token: string;
  name: string;
  symbol: string;
  creator: string;
  contractSet: number;
  poolId: string | null;
  creatorFeeBps: number;
  protocolFeeBps: number;
  sniperFeeBps: number;
  sniperDuration: number;
  buyback: boolean;
  buybackShareBps: number;
  sitterDiscountBps: number;
  /** Lowercase quote token; null: BTCB. */
  quote: string | null;
  quoteSymbol: string | null;
  startTick: number | null;
  metadataHash: string;
  createdBlock: number;
  /** Launch transaction hash from the launches row; null when the index does not have it. */
  launchTx: string | null;
  /** Launch came through the Satoshi (anonymous) flow or the X bot. Shown as a label only. */
  satoshi: boolean;
  viaX: boolean;
  lockedInBridge: string;
  lockedByBuyback: string;
}

/** index: the Bitcoin side as BNBench's tracker sees it. */
export interface IndexBitcoin {
  network: string;
  custodyAddress: string | null;
  /** Null until the bridge links a Rune. */
  runeId: string | null;
  runeName: string | null;
  /** Launch state from the launches row (PREPARED … ETCHED), for lifecycle wording. */
  launchState: string | null;
  commitTxid: string | null;
  revealTxid: string | null;
  runeDivisibility: number;
  /** Rune units the tracker has on all unspent outputs of this Rune; null when it has none indexed. */
  indexedUnits: string | null;
  /** Of those, the units on custody's outputs. */
  custodyUnits: string | null;
  /** The tracker's tip. */
  tip: { height: number; blockHash: string; seenAt: number } | null;
  /** Confirmations the bridge waits for before a release. */
  depositConfirmations: number;
  /** Requests to Bitcoin that are not finished: status Pending, Batched or RefundRequested. */
  withdrawals: {
    seq: number;
    amount: string;
    status: string;
    requestedTx: string;
    batchTxid: string | null;
    /** The batch transaction is confirmed on Bitcoin according to the tracker (its Runes have left custody). */
    batchConfirmed: boolean;
    /** Optional: the batch transaction's own state in the tracker (signed, broadcast, confirmed), for wording. */
    batchStatus?: string | null;
  }[];
  /** Deposits that reached custody and are not released: status Seen or Confirmed. */
  deposits: { txid: string; vout: number; units: string; status: string; blockHeight: number | null }[];
  /** The latest outside look at custody's outputs; null when it has not run. */
  explorerCheck: { status: string; checkedAt: number; sources: string[]; outputs: number } | null;
  /** The indexer's BSC cursor. */
  bscCursor: { block: number; seenAt: number } | null;
  /**
   * Optional: hash of the tracker's own block row at `tip.height`, read in the same snapshot as the figures.
   * It differs from `tip.blockHash` when the tracker undid or replaced a block while the rows were read
   * (a reorg): the Bitcoin-side figures are then inconsistent and no check may pass or fail on them.
   */
  tipRowHash?: string | null;
  /**
   * Optional: Rune units that reached custody without a valid deposit (deposit rows with status Skipped: no
   * memo, a bad address). They stay in custody and nobody is owed coins for them, so custody holds that much
   * more than the bridge accounts for. Named here so the difference is tied to specific Bitcoin outputs.
   */
  skippedDeposits?: { txid: string; vout: number; units: string; reason: string | null }[];
}

/** repo: one reference build, made from forge artifacts by scripts/build-references.mjs. */
export interface ReferenceBuild {
  /** e.g. `set1/BNBenchHook`. */
  name: string;
  source: string;
  compiler: string;
  optimizerRuns: number;
  evmVersion: string;
  viaIr: boolean;
  /** Runtime bytecode with every immutable slot zeroed, 0x-prefixed. */
  template: string;
  /** keccak256 of `template`. */
  templateHash: string;
  /** Where each immutable sits in the runtime code: name -> list of {start, length} in bytes. */
  immutables: Record<string, { start: number; length: number }[]>;
  /** sha256 of the forge artifact the build was taken from. */
  artifactSha256: string;
  /** For a build of somebody else's source (Uniswap's PoolManager): the git commit of that source. */
  sourceCommit?: string;
}

export interface ReferenceBuilds {
  schema: "caliper-references/1";
  builds: ReferenceBuild[];
  /** Which build each role of each set must equal: `1.hook` -> `set1/BNBenchHook`. */
  roles: Record<string, string>;
}

/** repo: proofs/manifest.json and proofs/claims.json as loaded, with the digest checks already made. */
export interface EvidenceBundle {
  manifestSha256: string;
  toolchain: string;
  /** True only when every file digest in the manifest matched the files next to it. */
  valid: boolean;
  invalidReason?: string;
  claims: {
    id: string;
    statement: string;
    theorems: string[];
    leanFile: string;
    assumptions: string[];
    /** Contract sets whose hook the claim's model was written against. */
    contractSets: number[];
    /** The contract whose code must match for the claim to be applied to a coin: the hook, or the bridge for unit claims. */
    role: "hook" | "bridge";
  }[];
  notProved: string[];
}

export interface CoinCapture {
  schema: "caliper-capture/1";
  network: NetworkInfo;
  token: string;
  set: SetAddresses;
  launch: LaunchCapture | null;
  /** Why there is no launch capture, when there is none (index has no hash, node did not answer). */
  launchMissing?: string;
  /** Code of the token and of each contract of the set. */
  code: CodeCapture[];
  state: StateCapture;
  index: { coin: IndexCoin; bitcoin: IndexBitcoin };
  references: ReferenceBuilds;
  evidence: EvidenceBundle | null;
  /** When the capture was made, Unix seconds. */
  capturedAt: number;
}

/** chain: everything one trade receipt needs. */
export interface TradeCapture {
  schema: "caliper-trade-capture/1";
  network: NetworkInfo;
  receipt: RawReceipt;
  tx: RawTx;
  block: BscCheckpoint;
  /** The node's block hash for `receipt.blockNumber` at capture time: differs from the receipt's after a reorg. */
  canonicalHash: string;
  /** Both sets of this network, so a transaction that crosses two BNBench pools can be read. */
  sets: SetAddresses[];
  /**
   * The pools traded in this transaction, by lowercase token: terms as registered at launch (from the
   * coin's launch capture or `hook.poolConfig`), and the launch block's time.
   */
  pools: Record<
    string,
    {
      contractSet: ContractSetId;
      poolId: string;
      quote: string;
      quoteSymbol: string;
      quoteDecimals: number;
      symbol: string;
      creatorFeeBps: number;
      buybackShareBps: number;
      sitterDiscountBps: number;
      sniperFeeBps: number;
      sniperDuration: number;
      launchedAt: number;
      launchpad: string;
      /** Who the fee vault credited as creator when the report was made (may have changed since the trade). */
      creator: string | null;
    }
  >;
  /**
   * Historical state at the block BEFORE the trade's block, for set-2 sells and referrals. Null fields: the
   * node keeps no state that old (no archive), so the dependent rows are `unknown`.
   */
  history: {
    atBlock: number;
    referralShareBps: number | null;
    /** By lowercase router address: was it listed as trusted to name the seller. */
    sitterRouters: Record<string, boolean | null>;
    /** By `token:seller`: the seller's seat start (Unix seconds) and balance before the block. */
    seats: Record<string, { seatedSince: number | null; balance: string | null }>;
    /** Logs of the same block that could have changed any of the above before this transaction. */
    changedEarlierInBlock: boolean | null;
    failed: Record<string, string>;
  };
  capturedAt: number;
}
