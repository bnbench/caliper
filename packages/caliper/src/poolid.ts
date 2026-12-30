/**
 * Uniswap v4 pool ids and PoolManager storage slots, computed locally
 * (contracts/lib/v4-core: PoolId.sol, Position.sol, StateLibrary.sol).
 */
import { concat, encodeAbiParameters, encodePacked, keccak256, numberToHex, pad, type Hex } from "viem";

export interface PoolKeyParts {
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
}

/** `PoolIdLibrary.toId`: keccak256(abi.encode(poolKey)). */
export function poolIdOf(k: PoolKeyParts): string {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0 as Hex, k.currency1 as Hex, k.fee, k.tickSpacing, k.hooks as Hex],
    ),
  );
}

/** `StateLibrary.POOLS_SLOT` and the offsets inside `Pool.State`. */
export const POOLS_SLOT = 6n;
export const LIQUIDITY_OFFSET = 3n;
export const POSITIONS_OFFSET = 6n;

const word = (n: bigint): Hex => pad(numberToHex(n), { size: 32 });

/** Slot of `pools[poolId]` (its first word is slot0). */
export function poolStateSlot(poolId: string): Hex {
  return keccak256(concat([poolId as Hex, word(POOLS_SLOT)]));
}

export function poolLiquiditySlot(poolId: string): Hex {
  return word(BigInt(poolStateSlot(poolId)) + LIQUIDITY_OFFSET);
}

/** `Position.calculatePositionKey`: keccak256(abi.encodePacked(owner, tickLower, tickUpper, salt)). */
export function positionKey(owner: string, tickLower: number, tickUpper: number, salt: string): Hex {
  return keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [owner as Hex, tickLower, tickUpper, salt as Hex]));
}

/** Slot of `pools[poolId].positions[positionKey]` (its first word is the position's liquidity). */
export function positionSlot(poolId: string, key: string): Hex {
  const mapping = word(BigInt(poolStateSlot(poolId)) + POSITIONS_OFFSET);
  return keccak256(concat([key as Hex, mapping]));
}

/** slot0 word: sqrtPriceX96 in the low 160 bits, then the tick as int24. */
export function decodeSlot0(wordHex: string): { sqrtPriceX96: bigint; tick: number } {
  const v = BigInt(wordHex);
  const sqrtPriceX96 = v & ((1n << 160n) - 1n);
  let tick = Number((v >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96, tick };
}

/** A currency's ERC-6909 id in the PoolManager: its address as a number. */
export const currencyId = (token: string) => BigInt(token);
