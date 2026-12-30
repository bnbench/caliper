/**
 * The general check: what can be read about ANY token on BNB Smart Chain, with no launchpad's rules to
 * compare it with.
 *
 * It answers plain questions from three kinds of reads, all at one block:
 *   - what the address answers and where its code lives (owner, proxy slots);
 *   - which known function names are in its code (mint, pause, blocklist, fee and limit setters);
 *   - what one small buy, transfer and sell do in a simulated call, and where the pool's liquidity
 *     token sits.
 *
 * These are observations, not checks against a promise: there is no "expected" side, so nothing here is
 * a pass or a mismatch, nothing is proved, and there is no score. Every answer carries its scope: what
 * it does not show. `unknown` is used whenever a read failed.
 *
 * `buildGeneral` is a pure function of a `GeneralCapture`: the same capture gives the same report and
 * the same digest.
 */
import { digestOf } from "./canonical.js";
import { OTHER_SIGNATURES, POWER_SIGNATURES, pushedSelectors, signaturesFound, type PowerId } from "./selectors.js";
import type { Amount, BscCheckpoint, NetworkInfo, SourceRef, Value } from "./types.js";

// -------------------------------------------------------------------------------------------------
// Where tokens trade, per network. Every address was read back from the chain on 2026-12-30:
// router.factory() and router.WETH() answer the two addresses beside it, and each quote token answers
// its symbol. A capture reads factory() and WETH() again and refuses the market when they differ.
// -------------------------------------------------------------------------------------------------
export interface GeneralMarket {
  name: string;
  router: string;
  factory: string;
  wrapped: string;
  /** Other tokens a pool may be paired with; a trade through one of them takes two hops. */
  quotes: readonly string[];
  /** Contracts that hold liquidity tokens until a date. Their own documentation is the source. */
  lockers: readonly { name: string; address: string }[];
}

export const GENERAL_MARKETS: Record<number, GeneralMarket> = {
  56: {
    name: "PancakeSwap V2",
    router: "0x10ed43c718714eb63d5aa57b78b54704e256024e",
    factory: "0xca143ce32fe78f1f7019d7d551a6402fc5350c73",
    wrapped: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    quotes: ["0x55d398326f99059ff775485246999027b3197955", "0xe9e7cea3dedca5984780bafc599bd69add087d56"],
    // UNCX's PancakeSwap V2 locker, as listed in uncx-network/liquidity-locker-univ2-contracts
    lockers: [{ name: "UNCX", address: "0xc765bddb93b0d1c1a88282ba0fa6b2d00e3e0c83" }],
  },
  97: {
    name: "PancakeSwap V2 (testnet)",
    router: "0xd99d1c33f9fc3444f8101754abc46c52416550d1",
    factory: "0x6725f303b657a9451d8ba641348b6761a6cc7a17",
    wrapped: "0xae13d989dac2f0debff460ac112a837c89baa7cd",
    quotes: [],
    lockers: [],
  },
};

/** What the simulated buy pays, in the native coin's smallest unit: 0.005 BNB. */
export const PROBE_PAY = 5_000_000_000_000_000n;
/** Where the probe's code is laid for the simulated call, and who calls it. Neither holds anything on chain. */
export const PROBE_ADDRESS = "0x00000000000000000000000000000000ca11be55";
export const PROBE_CALLER = "0x00000000000000000000000000000000ca11be56";

export const BURN_ADDRESSES = ["0x000000000000000000000000000000000000dead", "0x0000000000000000000000000000000000000000"] as const;

// -------------------------------------------------------------------------------------------------
// The capture: everything the report is computed from
// -------------------------------------------------------------------------------------------------
/** What `TradeProbe.probe` returned. Amounts are decimal strings, revert data is hex. */
export interface ProbeOutcome {
  quoteOk: boolean;
  buyExpected: string;
  buyOk: boolean;
  buyReceived: string;
  buyGas: string;
  buyError: string;
  transferOk: boolean;
  transferSent: string;
  transferReceived: string;
  transferGas: string;
  transferError: string;
  approveOk: boolean;
  sellQuoteOk: boolean;
  sellAmount: string;
  sellExpected: string;
  sellOk: boolean;
  sellReceived: string;
  sellGas: string;
  sellError: string;
}

export interface GeneralPair {
  quote: string;
  quoteSymbol: string;
  quoteDecimals: number;
  pair: string;
  reserveToken: string;
  reserveQuote: string;
  lpSupply: string;
  /** Liquidity tokens at the dead address and the zero address. */
  lpBurned: string;
  lpLocked: { name: string; address: string; amount: string }[];
}

export interface GeneralCapture {
  schema: "caliper-general-capture/1";
  network: NetworkInfo;
  token: string;
  block: BscCheckpoint;
  capturedAt: number;
  /** Runtime code at the address, hex; null when there is none. */
  code: string | null;
  codeHash: string | null;
  proxy: {
    /** EIP-1967 implementation, admin and beacon slots, when they hold an address. */
    implementation: string | null;
    admin: string | null;
    beacon: string | null;
    /** EIP-1167 minimal proxy: the address this code forwards every call to. */
    cloneOf: string | null;
    /** Code the calls end up in (the implementation or the cloned contract), when it was read. */
    logicCode: string | null;
  };
  basics: {
    name: string | null;
    symbol: string | null;
    decimals: number | null;
    totalSupply: string | null;
    /** What owner() or getOwner() answered; null when neither answered. */
    owner: string | null;
    /** Tokens at the dead address and the zero address. */
    burned: string | null;
  };
  /** Null on a network with no market listed. `refused` says why the listed one was not used. */
  market: (Omit<GeneralMarket, "quotes" | "lockers"> & { wrappedSymbol: string; pairs: GeneralPair[]; refused: string | null }) | null;
  /** The simulated trade; null when there was no pool to trade through. */
  probe: { path: string[]; paid: string; outcome: ProbeOutcome | null; failed: string | null } | null;
  /** Reads that failed, with the node's words. A failed read is never taken for "no" or "zero". */
  failed: Record<string, string>;
}

// -------------------------------------------------------------------------------------------------
// The report
// -------------------------------------------------------------------------------------------------
export type Answer = "yes" | "no" | "partly" | "unknown" | "not_applicable";
export type ObservationSection = "identity" | "powers" | "trading" | "liquidity";

export interface Observation {
  /** Stable id, e.g. `powers.mint`. The site translates the question by it. */
  id: string;
  section: ObservationSection;
  question: string;
  answer: Answer;
  /** Stable code of `detail`, with the values it mentions, so the site can translate it. */
  code: string;
  params: Record<string, string>;
  /** The answer in a sentence. Restates what was read; never advice. */
  detail: string;
  /** `onchain`: read at the block. `simulated`: the outcome of a call that was run and thrown away. */
  method: "onchain" | "simulated";
  values: { label: string; value: Value }[];
  /** What this answer does not show, and the key of that text in `GENERAL_SCOPES`. */
  scope: string;
  scopeId: string;
  /** True when the answer names something a reader may want to look into. It is not a verdict. */
  look: boolean;
  sources: SourceRef[];
}

export interface GeneralReport {
  schema: "caliper-general/1";
  network: NetworkInfo;
  token: string;
  asOf: BscCheckpoint;
  basics: { name: string | null; symbol: string | null; decimals: number | null; totalSupply: string | null; burned: string | null; codeHash: string | null };
  observations: Observation[];
  /** What the general check does not look at, in plain words. */
  notChecked: string[];
  generatedAt: number;
  /** sha256 of the canonical JSON of the report without `generatedAt` and `digest`. */
  digest: string;
}

export const GENERAL_NOT_CHECKED: readonly string[] = [
  "Who holds the coins. A list of holders cannot be read from a node; it needs an index of every transfer.",
  "Whether the source code is published and matches the code at the address.",
  "What the functions found in the code do, and who may call them. Only their names were matched.",
  "Rules written inside the transfer function under no name of their own: a tax, a limit or a block can live there.",
  "Pools on other exchanges, PancakeSwap V3 pools and bonding curves. Only the V2 pools named here were read and traded through.",
  "Other wallets, other trade sizes and later blocks. The simulated trade is one small trade from one new contract at one block.",
  "When a locker releases liquidity tokens, and who can withdraw them then.",
];

/** The questions, by observation id. A translation is a table with the same keys. */
export const GENERAL_QUESTIONS = {
  "identity.upgradeable": "Can the code behind this address be replaced?",
  "identity.owner": "Does one address own the token?",
  "powers.mint": "Can new coins be created?",
  "powers.pause": "Can transfers be paused?",
  "powers.trading_switch": "Is there a switch for trading?",
  "powers.blocklist": "Can an address be blocked?",
  "powers.fee_change": "Can the fee on transfers be changed?",
  "powers.limits": "Can limits per trade or per wallet be set?",
  "trading.pool": "Is there a pool to trade it in?",
  "trading.buy": "Did a small test buy go through?",
  "trading.buy_loss": "Does a buy lose part on the way?",
  "trading.transfer": "Did a transfer between two wallets go through?",
  "trading.sell": "Did the test sell go through?",
  "trading.sell_loss": "Does a sell lose part on the way?",
  "liquidity.burned": "Is the pool's liquidity token burned?",
  "liquidity.locker": "Is the pool's liquidity token held by a known locker?",
} as const;
export type ObservationId = keyof typeof GENERAL_QUESTIONS;

/**
 * Every sentence an answer can carry, by its code, with the values it mentions in braces. The report's
 * `detail` is this sentence filled in; `code` and `params` let a translation do the same from its own
 * table. A sentence restates what was read. None of them is advice.
 */
export const GENERAL_DETAILS = {
  proxy_admin: "The address is a proxy. Its code is at {logic} today, and the admin {admin} can point it at other code.",
  proxy: "The address is a proxy. Its code is at {logic} today and can be pointed at other code.",
  clone: "The address is a fixed copy that forwards every call to the code at {logic}. It cannot be pointed elsewhere.",
  upgrade_function: "The code has an upgrade function: {names}.",
  no_proxy_found: "The address is not one of the proxy kinds Caliper knows, and its code has no upgrade function by a known name.",
  owner: "The token names {owner} as its owner.",
  renounced: "The owner is the zero or dead address, so nobody can use owner-only functions.",
  renounced_roles: "The owner is the zero or dead address, so nobody can use owner-only functions. The code also uses roles, whose holders were not read.",
  owner_unread: "The owner could not be read from the node.",
  roles: "The token has no owner function. Its code uses roles, whose holders were not read.",
  no_owner_function: "The token answers neither owner() nor getOwner().",
  no_code: "There is no code at this address.",
  code_unread: "The code the token runs could not be read.",
  names_found: "The code has a function by this name: {names}.",
  names_not_found: "None of the {count} function names Caliper knows for this is in the code.",
  no_market: "No exchange is listed for this network, so pools were not looked for.",
  is_wrapped: "This is the wrapped native coin itself, the coin the exchange trades every token against, so there is no trade of it to simulate.",
  market_refused: "The exchange could not be read: {reason}.",
  pool_empty: "{market} has a pool for it, but the pool holds nothing.",
  no_pool: "{market} has no pool for it.",
  pool: "{market} has a pool for it against {quote}.",
  nothing_to_trade: "There is no pool to trade through, so nothing was simulated.",
  probe_failed: "The simulated trade could not be run: {reason}.",
  bought: "The buy went through.",
  bought_nothing: "The buy went through but no coins arrived.",
  buy_reverted: "The buy was refused: {reason}.",
  no_buy: "The buy did not go through, so this step was not tried.",
  no_sell: "The sell did not go through, so there is nothing to measure.",
  no_quote: "The pool gave no quote to compare with.",
  loss: "{percent} less arrived than the pool quoted.",
  no_loss: "What arrived is what the pool quoted.",
  too_little: "Too few coins arrived from the buy to try this step: the pool pays nothing for so few.",
  transferred: "The transfer went through and all of it arrived.",
  transferred_less: "The transfer went through, and {percent} less arrived than was sent.",
  transfer_reverted: "The transfer was refused: {reason}.",
  sold: "The sell went through.",
  sold_for_nothing: "The sell went through but nothing was paid out.",
  approve_refused: "The sell could not be tried: the token refused the approval a sale needs.",
  sell_reverted: "The sell was refused: {reason}.",
  no_liquidity_token: "There is no pool, so there is no liquidity token to look for.",
  no_supply: "The pool reports no liquidity tokens.",
  lp_burned: "{percent} of the pool's liquidity tokens sit at the dead or zero address, where nobody can withdraw them.",
  no_lockers_listed: "No locker is listed for this network.",
  lp_not_in_locker: "None of the pool's liquidity tokens is held by a locker Caliper knows.",
  lp_in_locker: "{percent} of the pool's liquidity tokens are held by {names}. When they unlock was not read.",
} as const;
export type DetailCode = keyof typeof GENERAL_DETAILS;

/** What each kind of answer does not show. */
export const GENERAL_SCOPES = {
  proxy: "The standard proxy slots (EIP-1967), the minimal proxy pattern (EIP-1167) and upgrade functions by name. A home-made proxy would not be recognised.",
  owner: "What owner() or getOwner() answers. A token can give special rights to an address without calling it an owner.",
  names:
    "Names were matched, not behaviour. A function found may be limited, unused or harmless; a function not found may exist under another name or inside the transfer function.",
  pool: "The pools this exchange's factory lists for the token against the coins named. Not other exchanges.",
  probe:
    "One simulated trade of 0.005 BNB at this block, made by a contract that has never held anything, run by a node and thrown away. A token can treat wallets, other addresses, larger trades or later blocks differently, and its owner may be able to change this afterwards.",
  loss:
    "The difference between what the pool quoted and what arrived. A tax explains it in most tokens; a token that sells its own collected fees during the trade moves the price too.",
  lp: "Only the pool named here. Liquidity tokens held by other addresses were not classified: they may be locked elsewhere or held by a person.",
} as const;
export type ScopeId = keyof typeof GENERAL_SCOPES;

/** Labels of the values an answer shows. */
export const GENERAL_LABELS = ["Owner", "Pool", "Paired coin in the pool", "Coins in the pool", "Gas used", "Quoted", "Arrived", "Less", "Sent", "Burned share", "Share in a locker"] as const;
export type ValueLabel = (typeof GENERAL_LABELS)[number];

/** A sentence with its values put in. A value the sentence does not name is ignored. */
export const fillText = (template: string, params: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_m, k: string) => params[k] ?? "");

const lc = (s: string) => s.toLowerCase();
const isBurn = (a: string | null) => a !== null && (BURN_ADDRESSES as readonly string[]).includes(lc(a));
const bps = (part: bigint, whole: bigint): bigint | null => (whole > 0n ? (part * 10_000n) / whole : null);
const pct = (b: bigint): string => `${(Number(b) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** The text of a revert: `Error(string)` decoded, a panic named, anything else as its first bytes. */
export function revertText(data: string): string {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (hex.length === 0) return "no reason given";
  if (hex.startsWith("08c379a0") && hex.length >= 8 + 128) {
    const len = Number(BigInt("0x" + hex.slice(8 + 64, 8 + 128)));
    const body = hex.slice(8 + 128, 8 + 128 + Math.min(len, 68) * 2);
    let out = "";
    for (let i = 0; i + 1 < body.length; i += 2) {
      const c = parseInt(body.slice(i, i + 2), 16);
      out += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : "";
    }
    return out.length > 0 ? out : "no reason given";
  }
  if (hex.startsWith("4e487b71") && hex.length >= 8 + 64) {
    const code = Number(BigInt("0x" + hex.slice(8, 8 + 64)));
    const what = code === 0x11 ? "a number went out of range" : code === 0x12 ? "a division by zero" : code === 0x01 ? "a failed internal check" : `panic ${code}`;
    return `the token's code stopped on ${what}`;
  }
  return `error 0x${hex.slice(0, 8)}`;
}

/** The pool the trade goes through: the one against the wrapped native coin when it holds anything, else the first that does. */
export function mainPair(c: GeneralCapture): GeneralPair | null {
  // the wrapped native coin is what everything is traded against: it has no pool "of its own" to name
  if (c.market && lc(c.market.wrapped) === lc(c.token)) return null;
  const live = (c.market?.pairs ?? []).filter((p) => BigInt(p.reserveQuote) > 0n && BigInt(p.reserveToken) > 0n);
  return live.find((p) => lc(p.quote) === lc(c.market!.wrapped)) ?? live[0] ?? null;
}

interface Said {
  answer: Answer;
  code: DetailCode;
  params?: Record<string, string>;
  look?: boolean;
  values?: { label: ValueLabel; value: Value }[];
  sources?: SourceRef[];
}

export function buildGeneral(c: GeneralCapture): GeneralReport {
  const token = lc(c.token);
  const at = { chainId: c.block.chainId, blockNumber: c.block.blockNumber, blockHash: c.block.blockHash };
  const codeSrc: SourceRef[] = c.codeHash ? [{ kind: "bsc_code", address: token, codeHash: c.codeHash, ...at }] : [];
  const call = (address: string, fn: string): SourceRef => ({ kind: "bsc_call", address: lc(address), call: fn, ...at });
  const out: Observation[] = [];
  const amount = (raw: string, asset: string, decimals: number, symbol?: string): Value => ({
    kind: "amount",
    amount: { raw, asset: lc(asset), decimals, ...(symbol ? { symbol } : {}) } as Amount,
  });
  const say = (id: ObservationId, scope: ScopeId, method: Observation["method"], s: Said): void => {
    const params = s.params ?? {};
    out.push({
      id,
      section: id.slice(0, id.indexOf(".")) as ObservationSection,
      question: GENERAL_QUESTIONS[id],
      answer: s.answer,
      code: s.code,
      params,
      detail: fillText(GENERAL_DETAILS[s.code], params),
      method,
      values: s.values ?? [],
      scope: GENERAL_SCOPES[scope],
      scopeId: scope,
      look: s.look ?? false,
      sources: s.sources ?? [],
    });
  };

  const pushed = new Set([...pushedSelectors(c.code), ...pushedSelectors(c.proxy.logicCode)]);
  const logic = c.proxy.implementation ?? c.proxy.cloneOf;
  const logicMissing = logic !== null && c.proxy.logicCode === null;

  // ---------------------------------------------------------------- identity
  {
    const upgradeFns = signaturesFound(pushed, OTHER_SIGNATURES.upgrade);
    const where = c.proxy.implementation ?? c.proxy.beacon;
    if (where) say("identity.upgradeable", "proxy", "onchain", { answer: "yes", code: c.proxy.admin ? "proxy_admin" : "proxy", params: { logic: where, admin: c.proxy.admin ?? "" }, look: true, sources: codeSrc });
    else if (c.proxy.cloneOf) say("identity.upgradeable", "proxy", "onchain", { answer: "no", code: "clone", params: { logic: c.proxy.cloneOf }, sources: codeSrc });
    else if (upgradeFns.length > 0) say("identity.upgradeable", "proxy", "onchain", { answer: "yes", code: "upgrade_function", params: { names: upgradeFns.join(", ") }, look: true, sources: codeSrc });
    else say("identity.upgradeable", "proxy", "onchain", { answer: "no", code: "no_proxy_found", sources: codeSrc });
  }
  {
    const roles = signaturesFound(pushed, OTHER_SIGNATURES.roles).length > 0;
    const owner = c.basics.owner;
    const src = [call(token, "owner()")];
    const values: Said["values"] = owner ? [{ label: "Owner", value: { kind: "address", value: lc(owner) } }] : [];
    if (owner && !isBurn(owner)) say("identity.owner", "owner", "onchain", { answer: "yes", code: "owner", params: { owner: lc(owner) }, look: true, values, sources: src });
    else if (owner) say("identity.owner", "owner", "onchain", { answer: "no", code: roles ? "renounced_roles" : "renounced", look: roles, values, sources: src });
    // a read that failed for another reason than "the token has no such function" is unknown, never "no"
    else if (c.failed["owner"] !== undefined && !/revert|no data|returned no|0x$/i.test(c.failed["owner"])) say("identity.owner", "owner", "onchain", { answer: "unknown", code: "owner_unread", sources: src });
    else if (roles) say("identity.owner", "owner", "onchain", { answer: "unknown", code: "roles", look: true, sources: src });
    else say("identity.owner", "owner", "onchain", { answer: "no", code: "no_owner_function", sources: src });
  }

  // ---------------------------------------------------------------- powers, by function name
  for (const power of Object.keys(POWER_SIGNATURES) as PowerId[]) {
    const id = `powers.${power}` as ObservationId;
    const found = signaturesFound(pushed, POWER_SIGNATURES[power]);
    if (c.code === null) say(id, "names", "onchain", { answer: "not_applicable", code: "no_code" });
    else if (logicMissing) say(id, "names", "onchain", { answer: "unknown", code: "code_unread", sources: codeSrc });
    else if (found.length > 0) say(id, "names", "onchain", { answer: "yes", code: "names_found", params: { names: found.join(", ") }, look: true, sources: codeSrc });
    else say(id, "names", "onchain", { answer: "no", code: "names_not_found", params: { count: String(POWER_SIGNATURES[power].length) }, sources: codeSrc });
  }

  // ---------------------------------------------------------------- trading
  const pair = mainPair(c);
  const dec = c.basics.decimals ?? 18;
  const sym = c.basics.symbol ?? undefined;
  const market = c.market;
  if (!market) say("trading.pool", "pool", "onchain", { answer: "not_applicable", code: "no_market" });
  else if (lc(market.wrapped) === token) say("trading.pool", "pool", "onchain", { answer: "not_applicable", code: "is_wrapped" });
  else if (market.refused) say("trading.pool", "pool", "onchain", { answer: "unknown", code: "market_refused", params: { reason: market.refused } });
  else if (!pair) say("trading.pool", "pool", "onchain", { answer: "no", code: market.pairs.length > 0 ? "pool_empty" : "no_pool", params: { market: market.name }, look: true, sources: [call(market.factory, "getPair(address,address)")] });
  else
    say("trading.pool", "pool", "onchain", {
      answer: "yes",
      code: "pool",
      params: { market: market.name, quote: pair.quoteSymbol },
      values: [
        { label: "Pool", value: { kind: "address", value: lc(pair.pair) } },
        { label: "Paired coin in the pool", value: amount(pair.reserveQuote, pair.quote, pair.quoteDecimals, pair.quoteSymbol) },
        { label: "Coins in the pool", value: amount(pair.reserveToken, token, dec, sym) },
      ],
      sources: [call(market.factory, "getPair(address,address)"), call(pair.pair, "getReserves()")],
    });

  // an outcome counts only with the pool it went through
  const r = pair ? (c.probe?.outcome ?? null) : null;
  const probeSrc: SourceRef[] = market && c.probe ? [call(market.router, "Simulated trade (TradeProbe.probe)")] : [];
  /** No outcome at all: there was no pool, or the node would not run the simulation. */
  const untried = (id: ObservationId, scope: ScopeId): void =>
    pair ? say(id, scope, "simulated", { answer: "unknown", code: "probe_failed", params: { reason: c.probe?.failed ?? "it was not run" }, sources: probeSrc }) : say(id, scope, "simulated", { answer: "not_applicable", code: "nothing_to_trade" });
  const loss = (id: ObservationId, expected: bigint, received: bigint, quoted: boolean, asset: string, decimals: number, symbol: string | undefined): void => {
    const lost = quoted ? bps(expected > received ? expected - received : 0n, expected) : null;
    if (lost === null) return say(id, "loss", "simulated", { answer: "unknown", code: "no_quote", sources: probeSrc });
    say(id, "loss", "simulated", {
      answer: lost >= 10n ? "yes" : "no",
      code: lost >= 10n ? "loss" : "no_loss",
      params: lost >= 10n ? { percent: pct(lost) } : {},
      look: lost >= 100n,
      values: [
        { label: "Quoted", value: amount(expected.toString(), asset, decimals, symbol) },
        { label: "Arrived", value: amount(received.toString(), asset, decimals, symbol) },
        { label: "Less", value: { kind: "int", value: lost.toString(), unit: "bps" } },
      ],
      sources: probeSrc,
    });
  };

  if (!r) {
    untried("trading.buy", "probe");
    untried("trading.buy_loss", "loss");
    untried("trading.transfer", "probe");
    untried("trading.sell", "probe");
    untried("trading.sell_loss", "loss");
  } else {
    const noBuy: Said = { answer: "not_applicable", code: "no_buy", sources: probeSrc };
    const bought = r.buyOk && BigInt(r.buyReceived) > 0n;
    say("trading.buy", "probe", "simulated", {
      answer: bought ? "yes" : "no",
      code: bought ? "bought" : r.buyOk ? "bought_nothing" : "buy_reverted",
      params: !bought && !r.buyOk ? { reason: revertText(r.buyError) } : {},
      look: !bought,
      values: [{ label: "Gas used", value: { kind: "int", value: r.buyGas, unit: "units" } }],
      sources: probeSrc,
    });
    if (bought) loss("trading.buy_loss", BigInt(r.buyExpected), BigInt(r.buyReceived), r.quoteOk, token, dec, sym);
    else say("trading.buy_loss", "loss", "simulated", noBuy);

    const sent = BigInt(r.transferSent);
    const moved = r.transferOk && BigInt(r.transferReceived) > 0n;
    if (!bought) say("trading.transfer", "probe", "simulated", noBuy);
    else if (sent === 0n) say("trading.transfer", "probe", "simulated", { answer: "unknown", code: "too_little", sources: probeSrc });
    else {
      const lost = bps(sent > BigInt(r.transferReceived) ? sent - BigInt(r.transferReceived) : 0n, sent) ?? 0n;
      say("trading.transfer", "probe", "simulated", {
        answer: moved ? "yes" : "no",
        code: moved ? (lost >= 10n ? "transferred_less" : "transferred") : "transfer_reverted",
        params: moved ? (lost >= 10n ? { percent: pct(lost) } : {}) : { reason: revertText(r.transferError) },
        look: !moved || lost >= 100n,
        values: [
          { label: "Sent", value: amount(r.transferSent, token, dec, sym) },
          { label: "Arrived", value: amount(r.transferReceived, token, dec, sym) },
        ],
        sources: probeSrc,
      });
    }

    const sold = r.sellOk && BigInt(r.sellReceived) > 0n;
    // so few coins that the pool pays nothing for them: a failed sale then says nothing about the token
    const dust = r.sellQuoteOk && BigInt(r.sellExpected) === 0n;
    if (!bought) say("trading.sell", "probe", "simulated", noBuy);
    else if (BigInt(r.sellAmount) === 0n || (dust && !sold)) say("trading.sell", "probe", "simulated", { answer: "unknown", code: "too_little", sources: probeSrc });
    else
      say("trading.sell", "probe", "simulated", {
        answer: sold ? "yes" : "no",
        code: sold ? "sold" : !r.approveOk ? "approve_refused" : r.sellOk ? "sold_for_nothing" : "sell_reverted",
        params: !sold && r.approveOk && !r.sellOk ? { reason: revertText(r.sellError) } : {},
        look: !sold,
        values: [{ label: "Gas used", value: { kind: "int", value: r.sellGas, unit: "units" } }],
        sources: probeSrc,
      });
    if (!bought) say("trading.sell_loss", "loss", "simulated", noBuy);
    else if (sold && !dust) loss("trading.sell_loss", BigInt(r.sellExpected), BigInt(r.sellReceived), r.sellQuoteOk, "native", 18, "BNB");
    else say("trading.sell_loss", "loss", "simulated", { answer: "not_applicable", code: "no_sell", sources: probeSrc });
  }

  // ---------------------------------------------------------------- liquidity
  if (!pair) {
    say("liquidity.burned", "lp", "onchain", { answer: "not_applicable", code: "no_liquidity_token" });
    say("liquidity.locker", "lp", "onchain", { answer: "not_applicable", code: "no_liquidity_token" });
  } else {
    const supply = BigInt(pair.lpSupply);
    const src = [call(pair.pair, "totalSupply()"), call(pair.pair, "balanceOf(address)")];
    const locked = pair.lpLocked.reduce((sum, l) => sum + BigInt(l.amount), 0n);
    const burned = bps(BigInt(pair.lpBurned), supply);
    const lockedShare = bps(locked, supply);
    const held = bps(BigInt(pair.lpBurned) + locked, supply);
    if (burned === null) say("liquidity.burned", "lp", "onchain", { answer: "unknown", code: "no_supply", sources: src });
    else
      say("liquidity.burned", "lp", "onchain", {
        answer: burned >= 9_900n ? "yes" : burned <= 100n ? "no" : "partly",
        code: "lp_burned",
        params: { percent: pct(burned) },
        // marked only when under half is burned or in a locker
        look: held !== null && held < 5_000n,
        values: [{ label: "Burned share", value: { kind: "int", value: burned.toString(), unit: "bps" } }],
        sources: src,
      });
    const names = pair.lpLocked.filter((l) => BigInt(l.amount) > 0n).map((l) => l.name);
    if (lockedShare === null) say("liquidity.locker", "lp", "onchain", { answer: "unknown", code: "no_supply", sources: src });
    else if (pair.lpLocked.length === 0) say("liquidity.locker", "lp", "onchain", { answer: "not_applicable", code: "no_lockers_listed", sources: src });
    else if (lockedShare === 0n) say("liquidity.locker", "lp", "onchain", { answer: "no", code: "lp_not_in_locker", sources: src });
    else
      say("liquidity.locker", "lp", "onchain", {
        answer: lockedShare >= 9_900n ? "yes" : "partly",
        code: "lp_in_locker",
        params: { percent: pct(lockedShare), names: names.join(", ") },
        values: [{ label: "Share in a locker", value: { kind: "int", value: lockedShare.toString(), unit: "bps" } }],
        sources: src,
      });
  }

  const body: Omit<GeneralReport, "generatedAt" | "digest"> = {
    schema: "caliper-general/1",
    network: c.network,
    token,
    asOf: c.block,
    basics: { name: c.basics.name, symbol: c.basics.symbol, decimals: c.basics.decimals, totalSupply: c.basics.totalSupply, burned: c.basics.burned, codeHash: c.codeHash },
    observations: out,
    notChecked: [...GENERAL_NOT_CHECKED],
  };
  return { ...body, generatedAt: c.capturedAt, digest: digestOf(body) };
}
