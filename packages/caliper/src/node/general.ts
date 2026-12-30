/**
 * The general check's reads: everything `buildGeneral` needs about one token, at one block.
 *
 * Node calls for one token (read-only; nothing is sent or signed):
 *   1  the latest block
 *   1  the code at the address
 *   2  the EIP-1967 implementation and beacon slots (+1 for the admin slot when it is a proxy)
 *   1  one multicall: name, symbol, decimals, supply, owner, burned balances, the exchange's factory and
 *      wrapped coin, and the pools the factory lists
 *   1  one multicall over the pools found: reserves, liquidity tokens, where they sit   (only with a pool)
 *   1  the code the calls end up in                                                     (only for a proxy)
 *   1  the simulated trade                                                              (only with a pool)
 * So 5 calls for a token with no pool, 7 with one, up to 9 for a proxy with one.
 *
 * The simulated trade is an `eth_call` with a state override: the probe's code is laid over an unused
 * address and both it and the caller are given some native coin, for that one call only.
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, parseAbi, type Abi, type Hex, type PublicClient } from "viem";
import { BURN_ADDRESSES, GENERAL_MARKETS, PROBE_ADDRESS, PROBE_CALLER, PROBE_PAY, mainPair, type GeneralCapture, type GeneralPair, type ProbeOutcome } from "../general.js";
import { TRADE_PROBE_CODE, tradeProbeAbi } from "../probe.js";
import type { NetworkInfo } from "../types.js";
import { SLOT_ADMIN, SLOT_IMPLEMENTATION, aggregate, checkpoint, slotAddress } from "./chain.js";

const tokenAbi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function owner() view returns (address)",
  "function getOwner() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
]) as unknown as Abi;
const routerAbi = parseAbi(["function factory() view returns (address)", "function WETH() view returns (address)"]) as unknown as Abi;
const factoryAbi = parseAbi(["function getPair(address,address) view returns (address)"]) as unknown as Abi;
const pairAbi = parseAbi([
  "function getReserves() view returns (uint112, uint112, uint32)",
  "function token0() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]) as unknown as Abi;

/** keccak256("eip1967.proxy.beacon") - 1 */
const SLOT_BEACON = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex;
const CLONE = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;
const ZERO = "0x0000000000000000000000000000000000000000";
const lc = (s: string) => s.toLowerCase();
const words = (e: unknown): string => String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 200);
const str = (v: unknown): string | null => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80) : null);
const big = (v: unknown): string | null => (typeof v === "bigint" ? v.toString() : null);

export async function captureGeneral(client: PublicClient, p: { network: NetworkInfo; token: string; now?: number }): Promise<GeneralCapture> {
  const head = checkpoint(p.network.chainId, await client.getBlock({ blockTag: "latest" }));
  const blockNumber = BigInt(head.blockNumber);
  const address = getAddress(p.token);
  const token = lc(address);
  const cfg = GENERAL_MARKETS[p.network.chainId] ?? null;
  const failed: Record<string, string> = {};

  // ---- the token's own answers, and the exchange's
  // the wrapped native coin itself is not looked up against anything: there is no trade of it to simulate
  const quotes = cfg && cfg.wrapped !== token ? [cfg.wrapped, ...cfg.quotes].filter((q) => lc(q) !== token) : [];
  const plan = [
    ...["name", "symbol", "decimals", "totalSupply", "owner", "getOwner"].map((f) => ({ path: f, target: address, abi: tokenAbi, functionName: f, args: [] as unknown[] })),
    ...BURN_ADDRESSES.map((a, i) => ({ path: `burned${i}`, target: address, abi: tokenAbi, functionName: "balanceOf", args: [a] as unknown[] })),
    ...(cfg
      ? [
          { path: "factory", target: cfg.router, abi: routerAbi, functionName: "factory", args: [] as unknown[] },
          { path: "wrapped", target: cfg.router, abi: routerAbi, functionName: "WETH", args: [] as unknown[] },
          ...quotes.flatMap((q) => [
            { path: `pair:${q}`, target: cfg.factory, abi: factoryAbi, functionName: "getPair", args: [address, q] as unknown[] },
            { path: `symbol:${q}`, target: q, abi: tokenAbi, functionName: "symbol", args: [] as unknown[] },
            { path: `decimals:${q}`, target: q, abi: tokenAbi, functionName: "decimals", args: [] as unknown[] },
          ]),
        ]
      : []),
  ];
  const [code, implWord, beaconWord, first] = await Promise.all([
    client.getCode({ address, blockNumber }),
    client.getStorageAt({ address, slot: SLOT_IMPLEMENTATION, blockNumber }).catch(() => undefined),
    client.getStorageAt({ address, slot: SLOT_BEACON, blockNumber }).catch(() => undefined),
    aggregate(client, blockNumber, plan),
  ]);
  const v = first.values;
  for (const k of ["name", "symbol", "decimals", "totalSupply"]) if (first.failed[k]) failed[k] = first.failed[k]!;
  const hasCode = Boolean(code && code !== "0x");
  const ownerRaw = (v.get("owner") ?? v.get("getOwner")) as string | undefined;
  if (ownerRaw === undefined && first.failed["owner"] && first.failed["getOwner"]) failed["owner"] = first.failed["owner"]!;
  const b0 = v.get("burned0");
  const b1 = v.get("burned1");

  // ---- proxy
  const implementation = slotAddress(implWord);
  const beacon = slotAddress(beaconWord);
  const cloneOf = hasCode ? (CLONE.exec(lc(code!))?.[1] ?? null) : null;
  const logic = implementation ?? (cloneOf ? `0x${cloneOf}` : null);
  const [admin, logicCode] = await Promise.all([
    implementation ? client.getStorageAt({ address, slot: SLOT_ADMIN, blockNumber }).then(slotAddress, () => null) : Promise.resolve(null),
    logic
      ? client.getCode({ address: getAddress(logic), blockNumber }).then(
          (c) => (c && c !== "0x" ? lc(c) : null),
          (e) => ((failed["logicCode"] = words(e)), null),
        )
      : Promise.resolve(null),
  ]);

  // ---- pools
  let market: GeneralCapture["market"] = null;
  if (cfg) {
    const factory = v.get("factory") as string | undefined;
    const wrapped = v.get("wrapped") as string | undefined;
    const refused =
      !factory || !wrapped
        ? "the router did not answer"
        : lc(factory) !== cfg.factory || lc(wrapped) !== cfg.wrapped
          ? "the router names another factory or wrapped coin than the ones listed"
          : null;
    const found = refused
      ? []
      : quotes.map((q) => ({ quote: lc(q), pair: v.get(`pair:${q}`) as string | undefined, symbol: str(v.get(`symbol:${q}`)) ?? "?", decimals: Number(v.get(`decimals:${q}`) ?? 18) })).filter((x) => x.pair && lc(x.pair) !== ZERO);
    const pairs: GeneralPair[] = [];
    if (found.length > 0) {
      const second = await aggregate(
        client,
        blockNumber,
        found.flatMap((f) => [
          { path: `res:${f.pair}`, target: f.pair!, abi: pairAbi, functionName: "getReserves", args: [] as unknown[] },
          { path: `t0:${f.pair}`, target: f.pair!, abi: pairAbi, functionName: "token0", args: [] as unknown[] },
          { path: `lp:${f.pair}`, target: f.pair!, abi: pairAbi, functionName: "totalSupply", args: [] as unknown[] },
          ...BURN_ADDRESSES.map((a, i) => ({ path: `lpb${i}:${f.pair}`, target: f.pair!, abi: pairAbi, functionName: "balanceOf", args: [a] as unknown[] })),
          ...cfg.lockers.map((l) => ({ path: `lock:${l.address}:${f.pair}`, target: f.pair!, abi: pairAbi, functionName: "balanceOf", args: [l.address] as unknown[] })),
        ]),
      );
      const s = second.values;
      for (const f of found) {
        const res = s.get(`res:${f.pair}`) as readonly [bigint, bigint, number] | undefined;
        const t0 = s.get(`t0:${f.pair}`) as string | undefined;
        const lp = s.get(`lp:${f.pair}`);
        if (!res || !t0 || typeof lp !== "bigint") {
          failed[`pair:${lc(f.pair!)}`] = second.failed[`res:${f.pair}`] ?? "the pool did not answer";
          continue;
        }
        const tokenIs0 = lc(t0) === token;
        const burned = BURN_ADDRESSES.reduce((sum, _a, i) => sum + ((s.get(`lpb${i}:${f.pair}`) as bigint | undefined) ?? 0n), 0n);
        pairs.push({
          quote: f.quote,
          quoteSymbol: f.symbol,
          quoteDecimals: f.decimals,
          pair: lc(f.pair!),
          reserveToken: (tokenIs0 ? res[0] : res[1]).toString(),
          reserveQuote: (tokenIs0 ? res[1] : res[0]).toString(),
          lpSupply: lp.toString(),
          lpBurned: burned.toString(),
          lpLocked: cfg.lockers.map((l) => ({ name: l.name, address: l.address, amount: ((s.get(`lock:${l.address}:${f.pair}`) as bigint | undefined) ?? 0n).toString() })),
        });
      }
    }
    market = { name: cfg.name, router: cfg.router, factory: cfg.factory, wrapped: cfg.wrapped, wrappedSymbol: str(v.get(`symbol:${cfg.wrapped}`)) ?? "WBNB", pairs, refused };
  }

  const capture: GeneralCapture = {
    schema: "caliper-general-capture/1",
    network: p.network,
    token,
    block: head,
    capturedAt: p.now ?? Math.floor(Date.now() / 1000),
    code: hasCode ? lc(code!) : null,
    codeHash: hasCode ? keccak256(code!) : null,
    proxy: { implementation, admin, beacon, cloneOf: cloneOf ? `0x${cloneOf}` : null, logicCode },
    basics: {
      name: str(v.get("name")),
      symbol: str(v.get("symbol")),
      decimals: typeof v.get("decimals") === "number" ? (v.get("decimals") as number) : null,
      totalSupply: big(v.get("totalSupply")),
      owner: typeof ownerRaw === "string" ? lc(ownerRaw) : null,
      burned: typeof b0 === "bigint" || typeof b1 === "bigint" ? (((b0 as bigint | undefined) ?? 0n) + ((b1 as bigint | undefined) ?? 0n)).toString() : null,
    },
    market,
    probe: null,
    failed,
  };

  // ---- the simulated trade, through the pool the report will name
  const pair = mainPair(capture);
  if (cfg && pair) {
    const path = lc(pair.quote) === cfg.wrapped ? [cfg.wrapped, token] : [cfg.wrapped, pair.quote, token];
    capture.probe = { path, paid: PROBE_PAY.toString(), outcome: null, failed: null };
    try {
      const { data } = await client.call({
        account: PROBE_CALLER,
        to: PROBE_ADDRESS,
        value: PROBE_PAY,
        gas: 8_000_000n,
        blockNumber,
        data: encodeFunctionData({ abi: tradeProbeAbi, functionName: "probe", args: [getAddress(cfg.router), path.map((a) => getAddress(a))] }),
        stateOverride: [
          { address: PROBE_ADDRESS, code: TRADE_PROBE_CODE, balance: 0n },
          { address: PROBE_CALLER, balance: PROBE_PAY * 10n },
        ],
      });
      if (!data || data === "0x") throw new Error("the node returned nothing for the simulated call");
      const r = decodeFunctionResult({ abi: tradeProbeAbi, functionName: "probe", data }) as unknown as Record<string, unknown>;
      const n = (k: string) => (r[k] as bigint).toString();
      const outcome: ProbeOutcome = {
        quoteOk: Boolean(r.quoteOk),
        buyExpected: n("buyExpected"),
        buyOk: Boolean(r.buyOk),
        buyReceived: n("buyReceived"),
        buyGas: n("buyGas"),
        buyError: String(r.buyError),
        transferOk: Boolean(r.transferOk),
        transferSent: n("transferSent"),
        transferReceived: n("transferReceived"),
        transferGas: n("transferGas"),
        transferError: String(r.transferError),
        approveOk: Boolean(r.approveOk),
        sellQuoteOk: Boolean(r.sellQuoteOk),
        sellAmount: n("sellAmount"),
        sellExpected: n("sellExpected"),
        sellOk: Boolean(r.sellOk),
        sellReceived: n("sellReceived"),
        sellGas: n("sellGas"),
        sellError: String(r.sellError),
      };
      capture.probe.outcome = outcome;
    } catch (e) {
      capture.probe.failed = words(e);
    }
  }
  return capture;
}
