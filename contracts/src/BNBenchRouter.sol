// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {IRuneLaunchpad} from "./interfaces/IRuneLaunchpad.sol";
import {IPancakeV3SwapRouter, IWBNB} from "./interfaces/IPancake.sol";

/// @title BNBenchRouter
/// @notice The site's way to trade BNBench coins on their Uniswap v4 pools (SPEC.md 4.4): buy and sell
///         with BTCB, or with BNB through the PancakeSwap v3 WBNB/BTCB pool; launch with BNB; and quote
///         every trade exactly, hook fee included (call the quote functions with eth_call).
///         Anyone may also trade these pools through any Uniswap v4 router; this one holds no funds
///         between calls and has no special rights except launching on a creator's behalf.
contract BNBenchRouter is IUnlockCallback, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IRuneLaunchpad public immutable launchpad;
    IPoolManager public immutable poolManager;
    IERC20 public immutable btcb;
    /// @notice Zero on networks without a WBNB/BTCB pool; the BNB functions then revert.
    IWBNB public immutable wbnb;
    IPancakeV3SwapRouter public immutable pancakeRouter;
    uint24 public pancakePoolFee;

    struct SwapData {
        PoolKey key;
        bool isBuy;
        uint256 amountIn;
        address payer;
        address to;
        bool quote;
        /// @dev Sells stop at the coin's opening price, below which the pool has no liquidity (and
        ///      the hook reverts): that is what makes an oversized sell fill partly instead of failing.
        uint160 sqrtPriceLimitX96;
    }

    error ZeroValue();
    error Slippage();
    error NotCreator();
    error BnbDisabled();
    error BnbTransferFailed();
    error OnlyWbnb();
    error OnlyPoolManager();
    error UnknownToken();
    error ZeroAddress();
    error QuoteResult(uint256 amountIn, uint256 amountOut);

    event PancakePoolFeeSet(uint24 fee);

    constructor(
        address owner_,
        address launchpad_,
        address poolManager_,
        address wbnb_,
        address pancakeRouter_,
        uint24 pancakePoolFee_
    ) Ownable(owner_) {
        launchpad = IRuneLaunchpad(launchpad_);
        poolManager = IPoolManager(poolManager_);
        btcb = IERC20(IRuneLaunchpad(launchpad_).btcb());
        wbnb = IWBNB(wbnb_);
        pancakeRouter = IPancakeV3SwapRouter(pancakeRouter_);
        pancakePoolFee = pancakePoolFee_;
    }

    receive() external payable {
        if (msg.sender != address(wbnb)) revert OnlyWbnb();
    }

    function setPancakePoolFee(uint24 fee) external onlyOwner {
        pancakePoolFee = fee;
        emit PancakePoolFeeSet(fee);
    }

    function bnbEnabled() public view returns (bool) {
        return address(wbnb) != address(0) && address(pancakeRouter) != address(0);
    }

    // ---------------------------------------------------------------------------------------------
    // BTCB
    // ---------------------------------------------------------------------------------------------

    /// @notice Buy `token` with exactly `btcbIn` BTCB pulled from the caller (approve this router).
    function buy(address token, uint256 btcbIn, uint256 minTokensOut, address to)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        (, tokensOut) = _swap(token, true, btcbIn, msg.sender, to);
        if (tokensOut < minTokensOut) revert Slippage();
    }

    /// @notice Sell up to `tokensIn` for BTCB. If the pool cannot take all of it, only what it takes is pulled.
    function sell(address token, uint256 tokensIn, uint256 minBtcbOut, address to)
        external
        nonReentrant
        returns (uint256 btcbOut)
    {
        (, btcbOut) = _swap(token, false, tokensIn, msg.sender, to);
        if (btcbOut < minBtcbOut) revert Slippage();
    }

    // ---------------------------------------------------------------------------------------------
    // BNB
    // ---------------------------------------------------------------------------------------------

    function buyWithBNB(address token, uint256 minTokensOut, address to)
        external
        payable
        nonReentrant
        returns (uint256 tokensOut)
    {
        if (msg.value == 0) revert ZeroValue();
        uint256 btcbIn = _bnbToBtcb(msg.value);
        uint256 used;
        (used, tokensOut) = _swap(token, true, btcbIn, address(this), to);
        if (tokensOut < minTokensOut) revert Slippage();
        if (btcbIn > used) btcb.safeTransfer(to, btcbIn - used);
    }

    /// @notice Sell `tokensIn` (approve this router) for BNB sent to `to`.
    function sellForBNB(address token, uint256 tokensIn, uint256 minBnbOut, address to)
        external
        nonReentrant
        returns (uint256 bnbOut)
    {
        (, uint256 btcbOut) = _swap(token, false, tokensIn, msg.sender, address(this));
        bnbOut = _btcbToBnb(btcbOut, minBnbOut);
        (bool ok,) = to.call{value: bnbOut}("");
        if (!ok) revert BnbTransferFailed();
    }

    /// @notice Launch with BNB: `msg.value` = `t.etchFeeWei` + BNB for the dev buy. Caller must be the creator.
    function createTokenWithBNB(
        IRuneLaunchpad.LaunchTicket calldata t,
        bytes calldata sig,
        uint256 minTokensOut
    ) external payable nonReentrant returns (address token) {
        if (msg.sender != t.creator) revert NotCreator();
        if (msg.value < t.etchFeeWei) revert ZeroValue();
        uint256 devBnb = msg.value - t.etchFeeWei;
        uint256 btcbIn;
        if (devBnb > 0) {
            btcbIn = _bnbToBtcb(devBnb);
            btcb.forceApprove(address(launchpad), btcbIn);
        }
        token = launchpad.createToken{value: t.etchFeeWei}(t, sig, btcbIn, minTokensOut);
        uint256 left = btcb.balanceOf(address(this));
        if (left > 0) btcb.safeTransfer(t.creator, left);
    }

    // ---------------------------------------------------------------------------------------------
    // Quotes: state-changing simulations that always revert; call them with eth_call.
    // ---------------------------------------------------------------------------------------------

    /// @notice Tokens out for `btcbIn` BTCB, after the hook fee.
    function quoteBuy(address token, uint256 btcbIn) external returns (uint256 btcbUsed, uint256 tokensOut) {
        return _quote(token, true, btcbIn);
    }

    /// @notice BTCB out for `tokensIn`, after the hook fee; `tokensUsed` is less when the pool cannot take all.
    function quoteSell(address token, uint256 tokensIn) external returns (uint256 tokensUsed, uint256 btcbOut) {
        return _quote(token, false, tokensIn);
    }

    function _quote(address token, bool isBuy, uint256 amountIn) internal returns (uint256, uint256) {
        SwapData memory s = _swapData(token, isBuy, amountIn, address(0), address(0), true);
        try poolManager.unlock(abi.encode(s)) {
            revert ZeroValue(); // unreachable: the callback always reverts in quote mode
        } catch (bytes memory err) {
            if (err.length != 68 || bytes4(err) != QuoteResult.selector) {
                assembly ("memory-safe") {
                    revert(add(err, 32), mload(err))
                }
            }
            uint256 used;
            uint256 out;
            assembly ("memory-safe") {
                used := mload(add(err, 36))
                out := mload(add(err, 68))
            }
            return (used, out);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    function _swapData(address token, bool isBuy, uint256 amountIn, address payer, address to, bool quote)
        internal
        view
        returns (SwapData memory s)
    {
        IRuneLaunchpad.Coin memory coin = launchpad.coins(token);
        if (coin.creator == address(0)) revert UnknownToken();
        s.key = launchpad.poolKey(token);
        s.isBuy = isBuy;
        s.amountIn = amountIn;
        s.payer = payer;
        s.to = to;
        s.quote = quote;
        s.sqrtPriceLimitX96 =
            isBuy ? TickMath.MAX_SQRT_PRICE - 1 : TickMath.getSqrtPriceAtTick(coin.tickLower);
    }

    function _swap(address token, bool isBuy, uint256 amountIn, address payer, address to)
        internal
        returns (uint256 used, uint256 out)
    {
        if (amountIn == 0) revert ZeroValue();
        if (to == address(0)) revert ZeroAddress();
        SwapData memory s = _swapData(token, isBuy, amountIn, payer, to, false);
        (used, out) = abi.decode(poolManager.unlock(abi.encode(s)), (uint256, uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        SwapData memory s = abi.decode(data, (SwapData));
        if (!s.isBuy) {
            // already at the opening price: everything has been sold back, the pool can take nothing
            (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(s.key.toId());
            if (sqrtPriceX96 <= s.sqrtPriceLimitX96) {
                if (s.quote) revert QuoteResult(0, 0);
                return abi.encode(uint256(0), uint256(0));
            }
        }
        BalanceDelta d = poolManager.swap(
            s.key,
            SwapParams({
                zeroForOne: !s.isBuy,
                // forge-lint: disable-next-line(unsafe-typecast)
                amountSpecified: -int256(s.amountIn),
                sqrtPriceLimitX96: s.sqrtPriceLimitX96
            }),
            ""
        );
        // token is currency0, BTCB currency1; the swapper's delta: negative = owed to the pool
        (int128 inDelta, int128 outDelta) = s.isBuy ? (d.amount1(), d.amount0()) : (d.amount0(), d.amount1());
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 used = uint256(uint128(-inDelta));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 out = uint256(uint128(outDelta));
        if (s.quote) revert QuoteResult(used, out);

        (Currency cin, Currency cout) =
            s.isBuy ? (s.key.currency1, s.key.currency0) : (s.key.currency0, s.key.currency1);
        poolManager.sync(cin);
        if (s.payer == address(this)) IERC20(Currency.unwrap(cin)).safeTransfer(address(poolManager), used);
        else IERC20(Currency.unwrap(cin)).safeTransferFrom(s.payer, address(poolManager), used);
        poolManager.settle();
        poolManager.take(cout, s.to, out);
        return abi.encode(used, out);
    }

    function _bnbToBtcb(uint256 amount) internal returns (uint256) {
        if (!bnbEnabled()) revert BnbDisabled();
        wbnb.deposit{value: amount}();
        IERC20(address(wbnb)).forceApprove(address(pancakeRouter), amount);
        return pancakeRouter.exactInputSingle(
            IPancakeV3SwapRouter.ExactInputSingleParams({
                tokenIn: address(wbnb),
                tokenOut: address(btcb),
                fee: pancakePoolFee,
                recipient: address(this),
                deadline: block.timestamp,
                amountIn: amount,
                amountOutMinimum: 0, // the caller's minTokensOut bounds the whole route
                sqrtPriceLimitX96: 0
            })
        );
    }

    function _btcbToBnb(uint256 amount, uint256 minOut) internal returns (uint256 out) {
        if (!bnbEnabled()) revert BnbDisabled();
        btcb.forceApprove(address(pancakeRouter), amount);
        out = pancakeRouter.exactInputSingle(
            IPancakeV3SwapRouter.ExactInputSingleParams({
                tokenIn: address(btcb),
                tokenOut: address(wbnb),
                fee: pancakePoolFee,
                recipient: address(this),
                deadline: block.timestamp,
                amountIn: amount,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        wbnb.withdraw(out);
    }
}
