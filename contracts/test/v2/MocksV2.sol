// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BNBenchHookV2} from "../../src/v2/BNBenchHookV2.sol";

/// Test-only v4 swapper like a third-party router: any swap type, any price limit, any hookData. The
/// caller pays and receives.
contract DataSwapper is IUnlockCallback {
    IPoolManager internal immutable pm;

    constructor(IPoolManager pm_) {
        pm = pm_;
    }

    struct Job {
        PoolKey key;
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
        address payer;
        bytes hookData;
    }

    function swap(PoolKey memory key, bool zeroForOne, int256 amountSpecified, bytes memory hookData)
        external
        returns (BalanceDelta)
    {
        uint160 limit = zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        return swapWithLimit(key, zeroForOne, amountSpecified, limit, hookData);
    }

    function swapWithLimit(
        PoolKey memory key,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 limit,
        bytes memory hookData
    ) public returns (BalanceDelta) {
        bytes memory job = abi.encode(Job(key, zeroForOne, amountSpecified, limit, msg.sender, hookData));
        return abi.decode(pm.unlock(job), (BalanceDelta));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        Job memory j = abi.decode(data, (Job));
        BalanceDelta d = pm.swap(
            j.key,
            SwapParams({
                zeroForOne: j.zeroForOne,
                amountSpecified: j.amountSpecified,
                sqrtPriceLimitX96: j.sqrtPriceLimitX96
            }),
            j.hookData
        );
        _settle(j.key.currency0, d.amount0(), j.payer);
        _settle(j.key.currency1, d.amount1(), j.payer);
        return abi.encode(d);
    }

    function _settle(Currency c, int128 amount, address payer) internal {
        if (amount < 0) {
            pm.sync(c);
            IERC20(Currency.unwrap(c)).transferFrom(payer, address(pm), uint256(uint128(-amount)));
            pm.settle();
        } else if (amount > 0) {
            pm.take(c, payer, uint256(uint128(amount)));
        }
    }
}

/// A launchpad written to misbehave: once the owner lists it on the hook it opens its own pools, and then
/// tries to pull liquidity out and to meddle with other launchpads' pools.
contract RogueLaunchpad is IUnlockCallback {
    IPoolManager internal immutable pm;
    BNBenchHookV2 internal immutable hook;

    constructor(IPoolManager pm_, BNBenchHookV2 hook_) {
        pm = pm_;
        hook = hook_;
    }

    function key(address token, address quote) public view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(token),
            currency1: Currency.wrap(quote),
            fee: 0,
            tickSpacing: 200,
            hooks: IHooks(address(hook))
        });
    }

    function register(PoolKey memory k, BNBenchHookV2.PoolParams memory p, address creator) external {
        hook.registerPool(k, p, creator);
    }

    function initialize(PoolKey memory k, int24 tick) external {
        pm.initialize(k, TickMath.getSqrtPriceAtTick(tick));
    }

    /// Positive delta adds liquidity from this contract's own tokens, negative removes, zero pokes.
    function modify(PoolKey memory k, int24 tickLower, int256 liquidityDelta) external {
        pm.unlock(abi.encode(k, tickLower, liquidityDelta));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory k, int24 tickLower, int256 liquidityDelta) = abi.decode(data, (PoolKey, int24, int256));
        (BalanceDelta d,) = pm.modifyLiquidity(
            k,
            ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: TickMath.maxUsableTick(200),
                liquidityDelta: liquidityDelta,
                salt: bytes32(0)
            }),
            ""
        );
        _settle(k.currency0, d.amount0());
        _settle(k.currency1, d.amount1());
        return "";
    }

    function _settle(Currency c, int128 amount) internal {
        if (amount < 0) {
            pm.sync(c);
            IERC20(Currency.unwrap(c)).transfer(address(pm), uint256(uint128(-amount)));
            pm.settle();
        } else if (amount > 0) {
            pm.take(c, address(this), uint256(uint128(amount)));
        }
    }
}
