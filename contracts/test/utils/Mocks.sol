// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

contract MockERC20 is ERC20 {
    uint8 internal immutable _dec;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}


/// Test-only v4 swapper for the paths the BNBenchRouter does not use: exact-output swaps, a caller-chosen
/// price limit, and (like most third-party routers) no price limit at all.
contract ExactSwapper is IUnlockCallback {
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
    }

    function swap(PoolKey memory key, bool zeroForOne, int256 amountSpecified) external returns (BalanceDelta) {
        uint160 limit = zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        return swapWithLimit(key, zeroForOne, amountSpecified, limit);
    }

    function swapWithLimit(PoolKey memory key, bool zeroForOne, int256 amountSpecified, uint160 limit)
        public
        returns (BalanceDelta)
    {
        bytes memory job = abi.encode(Job(key, zeroForOne, amountSpecified, limit, msg.sender));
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
            ""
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
