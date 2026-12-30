/**
 * Caliper: the evidence model.
 *
 * A report is a list of checks. Each check says WHAT was checked (a plain claim with expected and observed
 * values) separately from HOW it was checked (the evidence method and its sources). Amounts are raw integer
 * decimal strings with their asset and decimals; nothing is rounded before the screen.
 *
 * Nothing here gives a coin a score or a badge. A check passes only when its own inputs were read and agree.
 */

/** How a check was made. One label per check; it describes the evidence, never the outcome. */
export type EvidenceMethod =
  /** A specific contract read, receipt, log or balance at a named block. */
  | "onchain"
  /** A deployed program equals a reproducible reference build for this deployment. */
  | "code_match"
  /** Lean checked a stated property of a model under explicit assumptions. */
  | "model_proved"
  /** A specified input produced a result in a test, fork or local model. */
  | "simulated"
  /** Two independently obtained accounting quantities agree at the listed checkpoints. */
  | "reconciled";

/**
 * - `pass`: the inputs were read and agree with the claim.
 * - `mismatch`: the inputs were read and disagree. Always shown first.
 * - `pending`: a named lifecycle state explains why the claim cannot hold yet (a Rune waiting for
 *   confirmations, a crossing in flight). Never used to hide a confirmed difference.
 * - `unknown`: an input could not be obtained (no archive state, a stale index, unrecognised code).
 * - `not_applicable`: the claim does not concern this coin (no referrer on a first-set coin).
 */
export type CheckResult = "pass" | "mismatch" | "pending" | "unknown" | "not_applicable";

export type CheckSection = "identity" | "launch" | "trade" | "reserves" | "permissions" | "proofs";

/** A raw amount. `asset` is a lowercase token address, `native` for BNB, or `rune:<block>:<tx>`. */
export interface Amount {
  raw: string;
  asset: string;
  decimals: number;
  symbol?: string;
}

/** A value shown in the expected / observed columns. */
export type Value =
  | { kind: "amount"; amount: Amount }
  | { kind: "int"; value: string; unit?: "bps" | "seconds" | "tick" | "blocks" | "units" }
  | { kind: "address"; value: string }
  | { kind: "hash"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "text"; value: string };

/** A block the evidence is pinned to. */
export interface BscCheckpoint {
  chainId: number;
  blockNumber: number;
  blockHash: string;
  /** Block time, Unix seconds. */
  timestamp: number;
}

export interface BtcCheckpoint {
  network: string;
  height: number;
  blockHash: string;
  /** When BNBench's Bitcoin tracker last advanced, Unix seconds (not the block's own time). */
  seenAt: number;
}

/** Where a number came from. Enough for a reader to look it up without BNBench. */
export type SourceRef =
  | { kind: "bsc_log"; chainId: number; txHash: string; logIndex: number; address: string; event: string; blockNumber: number; blockHash: string }
  | { kind: "bsc_tx"; chainId: number; txHash: string; blockNumber: number; blockHash: string }
  | { kind: "bsc_call"; chainId: number; address: string; call: string; blockNumber: number; blockHash: string }
  | { kind: "bsc_code"; chainId: number; address: string; codeHash: string; blockNumber: number; blockHash: string }
  | { kind: "btc_tx"; network: string; txid: string; vout?: number; height?: number }
  /** A number from BNBench's own database (indexer or tracker). Not independent of BNBench. */
  | { kind: "bnbench_index"; table: string; note: string }
  /** An outside Bitcoin explorer BNBench's custody check asked. */
  | { kind: "btc_explorer"; name: string; note: string }
  /** A file in the repository: a reference build, a test, a vector file. */
  | { kind: "artifact"; path: string; sha256: string }
  | { kind: "theorem"; claimId: string; theorem: string; file: string; manifestSha256: string }
  | { kind: "rule"; rulesetId: string; rule: string };

/**
 * Freshness is reported apart from the result: a check can pass on old data and say so.
 * `ageSeconds` is measured when the report is built.
 */
export interface Freshness {
  bsc?: BscCheckpoint;
  btc?: BtcCheckpoint;
  /** True when a checkpoint is older than the policy allows; the reason names which one. */
  stale: boolean;
  staleReason?: string;
}

export interface Check {
  /** Stable id, e.g. `launch.pool_id`. Never reused for another claim. */
  id: string;
  section: CheckSection;
  /** The claim in plain English. The site translates by `id`; this text is the fallback and the export. */
  claim: string;
  result: CheckResult;
  /** Why the result is not `pass`, in plain English. Never invented: it restates the missing or differing input. */
  reason?: string;
  /** Stable code for `reason`, so the site can translate it. */
  reasonCode?: string;
  method: EvidenceMethod;
  expected?: Value;
  observed?: Value;
  /** observed - expected in raw units, signed decimal string; only for amounts and integers. */
  difference?: string;
  /** What must hold for the result to mean what the claim says. */
  assumptions: string[];
  /** What the check covers and does not cover. */
  scope: string;
  freshness: Freshness;
  sources: SourceRef[];
  /** sha256 of the canonical JSON of the inputs this check used. It identifies the inputs; it does not vouch for them. */
  inputsHash: string;
}

export interface ReportSummary {
  pass: number;
  mismatch: number;
  pending: number;
  unknown: number;
  notApplicable: number;
  /** The one line for the coin page: the first mismatch, else the first stale or unknown check, else null. */
  headline: { checkId: string; result: CheckResult; text: string } | null;
}

export type ContractSetId = 1 | 2;

export interface NetworkInfo {
  chainId: number;
  name: string;
  /** Test networks are labelled on every report and never share a cache with mainnet. */
  testnet: boolean;
}

/** One contract of the coin's set and what the report could say about its code. */
export interface ContractIdentity {
  role: "token" | "launchpad" | "hook" | "feeVault" | "router" | "bridge" | "poolManager";
  address: string;
  /** keccak256 of the runtime code read on chain; null when it was not read. */
  codeHash: string | null;
  /** Name of the reference build it was compared to; null when there is none in the repository. */
  reference: string | null;
  match: "match" | "mismatch" | "no_reference" | "not_read";
  /** On a mismatch: the first byte of the runtime code that differs from the reference build. */
  firstDiffOffset?: number;
  /**
   * Fixed values (immutables) in the code that could not be computed from public inputs, with the word
   * each holds. They are reported as read, not as matched; every other fixed value was computed and compared.
   */
  observedImmutables?: { name: string; value: string }[];
}

/** The pool's rules as the hook recorded them at launch. Fixed for the life of the pool. */
export interface PoolTerms {
  poolId: string;
  /** Lowercase address of the quote token (currency1). */
  quote: string;
  quoteSymbol: string;
  lpFee: number;
  tickSpacing: number;
  hook: string;
  startTick: number;
  startSqrtPriceX96: string;
  creatorFeeBps: number;
  protocolFeeBps: number;
  /** Share of the creator's part that buys the coin back, bps. First set: 0 or 10,000. */
  buybackShareBps: number;
  /** Second set only; 0 on the first. */
  sitterDiscountBps: number;
  sniperFeeBps: number;
  sniperDuration: number;
  /** Unix seconds: the launch block's time, start of the anti-sniper window. */
  launchedAt: number;
  liquidity: string;
  tickLower: number;
  tickUpper: number;
  /** Coins the launchpad actually paid into the pool at launch (its Transfer log), raw units. */
  deposited?: string;
  /** Supply minus `deposited`: rounding dust left in the launchpad, which has no function to move it. */
  dust?: string;
}

export interface CoinIdentity {
  token: string;
  name: string;
  symbol: string;
  contractSet: ContractSetId;
  creator: string;
  /** Who sent the launch transaction, and the contract it was sent to (launchpad, router, relayer). */
  launchSender: string;
  launchTo: string;
  launchKind: "direct" | "router" | "relayed" | "unknown";
  launchTx: string;
  launchBlock: number;
  launchBlockHash: string;
  /**
   * How BNBench's index lists the launch: through the anonymous Satoshi flow, or by the X bot. A label
   * from the index only; nothing about any other wallet is derived or shown.
   */
  labels?: ("satoshi" | "x")[];
  /** Who receives the creator's fees today according to the fee vault; may differ from `creator` after a handover. */
  feeReceiver?: string | null;
}

/** A power somebody still holds, or a rule nobody can change. */
export interface Power {
  id: string;
  /** `fixed`: no function changes it. `mutable`: the holder can. */
  kind: "fixed" | "mutable";
  /** Who: a role name and the address that holds it now (null for fixed rules). */
  role: string | null;
  holder: string | null;
  what: string;
  /** What the holder cannot do with it, where the code bounds it. */
  limit?: string;
  /** `code`: follows from matched contract code. `observed`: a value read today that code does not pin. */
  basis: "code" | "observed";
  contract: string;
}

/** Bitcoin side of one coin, in raw units. Every figure names where it came from in its check. */
export interface ReserveFigures {
  runeId: string | null;
  runeName: string | null;
  tokenDecimals: number;
  runeDivisibility: number;
  /** Token wei per raw Rune unit. */
  scale: string;
  issuedRuneUnits: string | null;
  custodyRuneUnits: string | null;
  outsideRuneUnits: string | null;
  /** (sent - released) on the bridge, token wei. */
  outstandingTokenUnits: string | null;
  /** Pending escrow on the bridge, token wei: requests not yet sent or refunded. */
  pendingTokenUnits: string | null;
  bridgeTokenBalance: string | null;
  /** balance - (outstanding + pending); negative is a shortfall. Signed decimal string. */
  bridgeExcess: string | null;
  bridgePaused: boolean | null;
  inFlight: InFlightItem[];
}

export interface InFlightItem {
  direction: "to_bitcoin" | "to_bsc";
  /** Bridge sequence number (to Bitcoin) or `txid:vout` (to BSC). */
  id: string;
  status: string;
  tokenUnits: string;
  runeUnits: string;
  btcTxid: string | null;
  bscTx: string | null;
}

export interface ProofClaim {
  id: string;
  statement: string;
  theorems: string[];
  assumptions: string[];
  /** `applies`: the coin's hook code equals the build the model was written against. */
  association: "applies" | "code_unmatched" | "manifest_invalid" | "manifest_missing";
}

export interface CaliperReport {
  schema: "caliper-report/1";
  /** Rules used for the fee and unit checks, e.g. `bnbench-set2@1`. */
  rulesetId: string;
  network: NetworkInfo;
  coin: CoinIdentity;
  /** Null when the launch receipt could not be read: the terms are then unknown, never taken from the index. */
  pool: PoolTerms | null;
  contracts: ContractIdentity[];
  powers: Power[];
  reserves: ReserveFigures;
  /** `notProved`: what no theorem here covers, in the proofs' own words. Empty when no manifest is loaded. */
  proofs: { manifestSha256: string | null; toolchain: string | null; claims: ProofClaim[]; notProved: string[] };
  /** Fee accounting for the whole coin at the report's block: what was credited and what was paid out. */
  fees: {
    quote: string;
    creatorAccrued: string | null;
    creatorClaimed: string | null;
    creatorReceiver: string | null;
    lockedByBuyback: string | null;
  };
  checks: Check[];
  summary: ReportSummary;
  /** Checkpoints every current-state read in this report was pinned to. */
  asOf: Freshness;
  /** When the report was built, Unix seconds. Left out of `digest`. */
  generatedAt: number;
  /** sha256 of the canonical JSON of the report without `generatedAt` and `digest`. */
  digest: string;
}

/** The answer for a token that is not a BNBench launch on this network. */
export interface UnsupportedReport {
  schema: "caliper-unsupported/1";
  network: NetworkInfo;
  token: string;
  reasonCode: "not_a_contract" | "not_bnbench_launch" | "flap_coin" | "cas20_set_coin" | "wrong_chain" | "bad_address";
  reason: string;
  /**
   * What any BEP-20 token answers, read at one block. Observations only: none of them is a claim about
   * safety, and a call that fails proves nothing about what the token can or cannot do.
   */
  basics: {
    asOf: BscCheckpoint;
    codeHash: string | null;
    name: string | null;
    symbol: string | null;
    decimals: number | null;
    totalSupply: string | null;
    owner: string | null;
    /** EIP-1967 implementation slot, when it holds an address. */
    proxyImplementation: string | null;
    proxyAdmin: string | null;
  } | null;
  /** Another BNBench page that does cover this token, if any. */
  seeAlso: { label: string; path: string }[];
  generatedAt: number;
}

// -------------------------------------------------------------------------------------------------
// Trade receipts
// -------------------------------------------------------------------------------------------------

export type SwapPath = "exactInBuy" | "exactOutBuy" | "exactInSell" | "exactOutSell";

export type FeeDestination = "creator" | "buyback" | "protocol" | "referrer" | "total";

export interface ReceiptRow {
  destination: FeeDestination;
  /** Who is credited: an address, or null for the buyback budget and the total. */
  recipient: string | null;
  expected: Amount | null;
  observed: Amount | null;
  /** observed - expected, signed raw units; null when either side is missing. */
  difference: string | null;
  result: CheckResult;
  /** Where the observed number was read. */
  sources: SourceRef[];
  /** Why a side is missing, when it is. */
  note?: string;
}

export interface TradeReceipt {
  schema: "caliper-trade/1";
  rulesetId: string;
  network: NetworkInfo;
  token: string;
  symbol: string;
  contractSet: ContractSetId;
  txHash: string;
  /** Log index of the hook's Trade event this receipt explains. */
  logIndex: number;
  block: BscCheckpoint;
  /** Other Trade events of BNBench pools in the same transaction, for the selector. */
  siblings: { logIndex: number; token: string; isBuy: boolean }[];
  isBuy: boolean;
  path: SwapPath | null;
  /** How the path was told apart: the fee is credited before the pool's Swap event or after it. */
  pathEvidence: string;
  trader: string;
  /** The contract that called the PoolManager (router, launchpad, aggregator). */
  swapSender: string;
  /** The launch transaction's own buy by the launchpad: no anti-sniper surcharge. */
  exemptFromSurcharge: boolean;
  quote: Amount;
  /** What the trader paid (buy) or received (sell), fee included or deducted. */
  quoteAmount: Amount;
  tokenAmount: Amount;
  /** The amount the fee rate is applied to. */
  feeBase: Amount | null;
  rates: {
    creatorBps: number | null;
    protocolBps: number;
    sniperBps: number | null;
    /** Bps of the creator's rate waived for the seller's seat time; null when it could not be reconstructed. */
    waiverBps: number | null;
    totalBps: number | null;
    referralShareBps: number | null;
    elapsedSeconds: number;
  };
  rows: ReceiptRow[];
  buyback: {
    budget: Amount;
    /** Quote actually spent by the hook's own swap. */
    spent: Amount | null;
    /** Budget not spent: stays in the fee vault, credited to nobody. */
    residual: Amount | null;
    /** Coins locked as the dead address's PoolManager claim. */
    coinsLocked: Amount | null;
  } | null;
  /** Not part of the fee: third-party pool fees, gas, relay fees, BNB conversion. Listed so they are not confused with it. */
  outside: { label: string; note: string }[];
  /** The first difference in raw units, in words; null when every row agrees. */
  firstDifference: string | null;
  checks: Check[];
  summary: ReportSummary;
  /** Fields that could not be reconstructed, and why. */
  unknowns: { field: string; reason: string }[];
  generatedAt: number;
  digest: string;
}

// -------------------------------------------------------------------------------------------------
// API envelopes (GET /v1/caliper/...)
// -------------------------------------------------------------------------------------------------

/** How the answer was served. During an outage the last snapshot is served with `stale: true` and the reason. */
export interface Served {
  /** When the served body was built, Unix seconds. */
  builtAt: number;
  /** True when a fresher one could not be built and this is the last known snapshot. */
  stale: boolean;
  staleReason?: string;
}

export type CaliperCoinResponse =
  | { supported: true; report: CaliperReport; served: Served }
  | {
      supported: false;
      report: UnsupportedReport;
      /**
       * The general check, for a contract that Caliper has no rules for. Absent when the address has no
       * code; null with `generalNote` when it could not be built this time.
       */
      general?: import("./general.js").GeneralReport | null;
      generalNote?: string;
      served: Served;
    };

export interface CaliperTradeResponse {
  receipt: TradeReceipt;
  served: Served;
}

/** GET /v1/caliper/rules/:rulesetId: the rules a report was checked against, and what backs them. */
export interface RulesetInfo {
  rulesetId: string;
  contractSet: ContractSetId;
  /** The constants of the rules, as decimal strings. */
  constants: Record<string, string>;
  /** Each rule in one sentence, with the Solidity function it restates. */
  rules: { id: string; text: string; solidity: string }[];
  /** Proof claims that apply to this ruleset; empty when the manifest is missing or invalid. */
  claims: ProofClaim[];
  manifestSha256: string | null;
  toolchain: string | null;
  /** What no proof here covers. */
  notProved: string[];
  /** sha256 of proofs/vectors/fees.json the rules were tested against; null when not available. */
  vectorsSha256: string | null;
}

/** `caliper` of GET /v1/site: null where the feature is off, and then the site shows no trace of it. */
export interface SiteCaliper {
  enabled: true;
  rulesets: string[];
}
