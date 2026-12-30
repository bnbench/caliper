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

import {IRuneLaunchpadV2} from "./interfaces/IRuneLaunchpadV2.sol";
import {IPancakeV3SwapRouter, IWBNB} from "../interfaces/IPancake.sol";

/// @title BNBenchRouterV2
/// @notice The site's way to trade coins of the second contract set (SPEC.md 4.9). A coin is priced in its
///         quote token (BTCB, or a token it is paired with). A trader can pay or be paid in:
///         - the quote token itself (`buy`, `sell`);
///         - BTCB (`buyWithBTCB`, `sellForBTCB`): for a paired coin the router first crosses the quote
///           token's own Uniswap v4 pool against BTCB, in the same transaction;
///         - BNB (`buyWithBNB`, `sellForBNB`, `createTokenWithBNB`): BNB and BTCB are swapped on the
///           PancakeSwap v3 WBNB/BTCB pool.
///         Every trade can name a referrer, passed to the pool's hook. On a sell the router also tells the
///         hook whose coins are sold, always the wallet it pulls them from (the caller), so a long holder
///         gets the pool's sitter discount. The quote functions run the real swaps and revert with the
///         result: call them with eth_call.
///         Anyone may also trade these pools through any Uniswap v4 router; this one holds no funds
///         between calls and has no special rights except launching on a creator's behalf.
contract BNBenchRouterV2 is IUnlockCallback, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IRuneLaunchpadV2 public immutable launchpad;
    IPoolManager public immutable poolManager;
    IERC20 public immutable btcb;
    /// @notice Zero on networks without a WBNB/BTCB pool; the BNB functions then revert.
    IWBNB public immutable wbnb;
    IPancakeV3SwapRouter public immutable pancakeRouter;
    uint24 public pancakePoolFee;

    /// @notice How to get between BTCB and a quote token: one Uniswap v4 pool holding both.
    struct QuoteRoute {
        PoolKey key;
        /// @dev Price limits for the two directions of that pool.
        uint160 limitToQuote;
        uint160 limitToBtcb;
    }

    mapping(address quote => QuoteRoute) internal _routes;

    uint8 internal constant KIND_TRADE = 0;
    uint8 internal constant KIND_HOP = 1;

    struct Job {
        PoolKey key;
        bool isBuy;
        /// @dev Pay (buy) or be paid (sell) in BTCB, crossing the quote token's route if the coin is paired.
        bool viaBtcb;
        uint256 amountIn;
        address payer;
        address to;
        /// @dev Receives quote tokens a route hop could not use.
        address refundTo;
        address referrer;
        bool quote;
        /// @dev The coin's opening price: sells stop there (the pool has no liquidity below it, and the
        ///      hook reverts), which makes an oversized sell fill partly instead of failing.
        uint160 floor;
    }

    error ZeroValue();
    error Slippage();
    error NotCreator();
    error BnbDisabled();
    error BnbTransferFailed();
    error OnlyWbnb();
    error OnlyPoolManager();
    error UnknownToken();
    error NoRoute();
    error BadRoute();
    error ZeroAddress();
    error QuoteResult(uint256 amountIn, uint256 amountOut);

    event PancakePoolFeeSet(uint24 fee);
    event QuoteRouteSet(address indexed quote, PoolKey key, uint160 limitToQuote, uint160 limitToBtcb);

    constructor(
        address owner_,
        address launchpad_,
        address poolManager_,
        address btcb_,
        address wbnb_,
        address pancakeRouter_,
        uint24 pancakePoolFee_
    ) Ownable(owner_) {
        if (launchpad_ == address(0) || poolManager_ == address(0) || btcb_ == address(0)) revert ZeroAddress();
        launchpad = IRuneLaunchpadV2(launchpad_);
        poolManager = IPoolManager(poolManager_);
        btcb = IERC20(btcb_);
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

    /// @notice Set the Uniswap v4 pool the router crosses between BTCB and `quote`. A zero limit means no
    ///         limit in that direction. Pass a key with tick spacing 0 to remove the route.
    function setQuoteRoute(address quote, PoolKey calldata key, uint160 limitToQuote, uint160 limitToBtcb)
        external
        onlyOwner
    {
        if (quote == address(0) || quote == address(btcb)) revert BadRoute();
        if (key.tickSpacing == 0) {
            delete _routes[quote];
            emit QuoteRouteSet(quote, key, 0, 0);
            return;
        }
        address c0 = Currency.unwrap(key.currency0);
        address c1 = Currency.unwrap(key.currency1);
        if (!((c0 == quote && c1 == address(btcb)) || (c0 == address(btcb) && c1 == quote))) revert BadRoute();
        // BTCB -> quote sells currency0 when BTCB is currency0; a sale of currency0 moves the price down
        bool toQuoteZeroForOne = c0 == address(btcb);
        if (limitToQuote == 0) limitToQuote = _noLimit(toQuoteZeroForOne);
        if (limitToBtcb == 0) limitToBtcb = _noLimit(!toQuoteZeroForOne);
        if (
            limitToQuote <= TickMath.MIN_SQRT_PRICE || limitToQuote >= TickMath.MAX_SQRT_PRICE
                || limitToBtcb <= TickMath.MIN_SQRT_PRICE || limitToBtcb >= TickMath.MAX_SQRT_PRICE
        ) revert BadRoute();
        _routes[quote] = QuoteRoute({key: key, limitToQuote: limitToQuote, limitToBtcb: limitToBtcb});
        emit QuoteRouteSet(quote, key, limitToQuote, limitToBtcb);
    }

    function quoteRoute(address quote) external view returns (QuoteRoute memory) {
        return _routes[quote];
    }

    function bnbEnabled() public view returns (bool) {
        return address(wbnb) != address(0) && address(pancakeRouter) != address(0);
    }

    // ---------------------------------------------------------------------------------------------
    // In the coin's quote token
    // ---------------------------------------------------------------------------------------------

    /// @notice Buy `token` with exactly `quoteIn` of its quote token pulled from the caller (approve this router).
    function buy(address token, uint256 quoteIn, uint256 minTokensOut, address to, address referrer)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        (, tokensOut) = _trade(token, true, false, quoteIn, msg.sender, to, to, referrer);
        if (tokensOut < minTokensOut) revert Slippage();
    }

    /// @notice Sell up to `tokensIn` for the coin's quote token. If the pool cannot take all of it, only
    ///         what it takes is pulled.
    function sell(address token, uint256 tokensIn, uint256 minQuoteOut, address to, address referrer)
        external
        nonReentrant
        returns (uint256 quoteOut)
    {
        (, quoteOut) = _trade(token, false, false, tokensIn, msg.sender, to, to, referrer);
        if (quoteOut < minQuoteOut) revert Slippage();
    }

    // ---------------------------------------------------------------------------------------------
    // In BTCB
    // ---------------------------------------------------------------------------------------------

    /// @notice Buy `token` with exactly `btcbIn` BTCB pulled from the caller. Same as `buy` for a coin
    ///         priced in BTCB; for a paired coin the BTCB first buys the quote token.
    function buyWithBTCB(address token, uint256 btcbIn, uint256 minTokensOut, address to, address referrer)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        (, tokensOut) = _trade(token, true, true, btcbIn, msg.sender, to, to, referrer);
        if (tokensOut < minTokensOut) revert Slippage();
    }

    /// @notice Sell up to `tokensIn` for BTCB.
    function sellForBTCB(address token, uint256 tokensIn, uint256 minBtcbOut, address to, address referrer)
        external
        nonReentrant
        returns (uint256 btcbOut)
    {
        (, btcbOut) = _trade(token, false, true, tokensIn, msg.sender, to, to, referrer);
        if (btcbOut < minBtcbOut) revert Slippage();
    }

    // ---------------------------------------------------------------------------------------------
    // In BNB
    // ---------------------------------------------------------------------------------------------

    function buyWithBNB(address token, uint256 minTokensOut, address to, address referrer)
        external
        payable
        nonReentrant
        returns (uint256 tokensOut)
    {
        if (msg.value == 0) revert ZeroValue();
        uint256 btcbIn = _bnbToBtcb(msg.value);
        uint256 used;
        (used, tokensOut) = _trade(token, true, true, btcbIn, address(this), to, to, referrer);
        if (tokensOut < minTokensOut) revert Slippage();
        if (btcbIn > used) btcb.safeTransfer(to, btcbIn - used);
    }

    /// @notice Sell `tokensIn` (approve this router) for BNB sent to `to`.
    function sellForBNB(address token, uint256 tokensIn, uint256 minBnbOut, address to, address referrer)
        external
        nonReentrant
        returns (uint256 bnbOut)
    {
        if (to == address(0)) revert ZeroAddress();
        (, uint256 btcbOut) = _trade(token, false, true, tokensIn, msg.sender, address(this), to, referrer);
        bnbOut = _btcbToBnb(btcbOut, minBnbOut);
        (bool ok,) = to.call{value: bnbOut}("");
        if (!ok) revert BnbTransferFailed();
    }

    /// @notice Launch with BNB: `msg.value` = `t.etchFeeWei` + BNB for the dev buy. Caller must be the creator.
    function createTokenWithBNB(
        IRuneLaunchpadV2.LaunchTicket calldata t,
        bytes calldata sig,
        uint256 minTokensOut
    ) external payable nonReentrant returns (address token) {
        if (msg.sender != t.creator) revert NotCreator();
        if (msg.value < t.etchFeeWei) revert ZeroValue();
        uint256 devBnb = msg.value - t.etchFeeWei;
        uint256 quoteIn;
        if (devBnb > 0) {
            quoteIn = _bnbToBtcb(devBnb);
            if (t.quote != address(btcb)) quoteIn = _btcbToQuote(t.quote, quoteIn);
            IERC20(t.quote).forceApprove(address(launchpad), quoteIn);
        }
        token = launchpad.createToken{value: t.etchFeeWei}(t, sig, quoteIn, minTokensOut);
        if (devBnb > 0) {
            IERC20(t.quote).forceApprove(address(launchpad), 0);
            _sweep(IERC20(t.quote), t.creator);
            if (t.quote != address(btcb)) _sweep(btcb, t.creator);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Quotes: state-changing simulations that always revert; call them with eth_call.
    // ---------------------------------------------------------------------------------------------

    /// @notice Tokens out for `quoteIn` of the coin's quote token, after the hook fee.
    function quoteBuy(address token, uint256 quoteIn) external returns (uint256 quoteUsed, uint256 tokensOut) {
        return _quote(token, true, false, quoteIn, address(0));
    }

    /// @notice Quote tokens out for `tokensIn`, after the hook fee; `tokensUsed` is less when the pool
    ///         cannot take all. `seller` is the wallet that would sell, for its sitter discount (zero: none).
    function quoteSell(address token, uint256 tokensIn, address seller)
        external
        returns (uint256 tokensUsed, uint256 quoteOut)
    {
        return _quote(token, false, false, tokensIn, seller);
    }

    /// @notice Tokens out for `btcbIn` BTCB, crossing the quote token's route for a paired coin.
    function quoteBuyWithBTCB(address token, uint256 btcbIn) external returns (uint256 btcbUsed, uint256 tokensOut) {
        return _quote(token, true, true, btcbIn, address(0));
    }

    /// @notice BTCB out for `tokensIn`, crossing the quote token's route for a paired coin.
    function quoteSellForBTCB(address token, uint256 tokensIn, address seller)
        external
        returns (uint256 tokensUsed, uint256 btcbOut)
    {
        return _quote(token, false, true, tokensIn, seller);
    }

    /// @dev `seller` only tells the hook whose seat time to read; a quote always reverts, so nothing is pulled.
    function _quote(address token, bool isBuy, bool viaBtcb, uint256 amountIn, address seller)
        internal
        returns (uint256, uint256)
    {
        Job memory j = _job(token, isBuy, viaBtcb, amountIn, seller, address(0), address(0), address(0));
        j.quote = true;
        try poolManager.unlock(abi.encode(KIND_TRADE, abi.encode(j))) {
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

    function _job(
        address token,
        bool isBuy,
        bool viaBtcb,
        uint256 amountIn,
        address payer,
        address to,
        address refundTo,
        address referrer
    ) internal view returns (Job memory j) {
        IRuneLaunchpadV2.Coin memory coin = launchpad.coins(token);
        if (coin.creator == address(0)) revert UnknownToken();
        j.key = launchpad.poolKey(token);
        j.isBuy = isBuy;
        // a coin priced in BTCB needs no route
        j.viaBtcb = viaBtcb && coin.quote != address(btcb);
        if (j.viaBtcb && _routes[coin.quote].key.tickSpacing == 0) revert NoRoute();
        j.amountIn = amountIn;
        j.payer = payer;
        j.to = to;
        j.refundTo = refundTo;
        j.referrer = referrer;
        j.floor = TickMath.getSqrtPriceAtTick(coin.tickLower);
    }

    function _trade(
        address token,
        bool isBuy,
        bool viaBtcb,
        uint256 amountIn,
        address payer,
        address to,
        address refundTo,
        address referrer
    ) internal returns (uint256 used, uint256 out) {
        if (amountIn == 0) revert ZeroValue();
        if (to == address(0)) revert ZeroAddress();
        Job memory j = _job(token, isBuy, viaBtcb, amountIn, payer, to, refundTo, referrer);
        (used, out) =
            abi.decode(poolManager.unlock(abi.encode(KIND_TRADE, abi.encode(j))), (uint256, uint256));
    }

    /// @dev BTCB held by this router to `quote`, through its route; the quote tokens come back here.
    function _btcbToQuote(address quote, uint256 btcbIn) internal returns (uint256 quoteOut) {
        if (_routes[quote].key.tickSpacing == 0) revert NoRoute();
        quoteOut = abi.decode(poolManager.unlock(abi.encode(KIND_HOP, abi.encode(quote, btcbIn))), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        (uint8 kind, bytes memory payload) = abi.decode(data, (uint8, bytes));
        if (kind == KIND_HOP) {
            (address quote, uint256 btcbIn) = abi.decode(payload, (address, uint256));
            QuoteRoute memory r = _routes[quote];
            (uint256 spent, uint256 got) = _hop(r.key, address(btcb), btcbIn, r.limitToQuote);
            _pay(Currency.wrap(address(btcb)), address(this), spent);
            poolManager.take(Currency.wrap(quote), address(this), got);
            return abi.encode(got);
        }
        Job memory j = abi.decode(payload, (Job));
        return j.isBuy ? _buy(j) : _sell(j);
    }

    function _buy(Job memory j) internal returns (bytes memory) {
        Currency quoteCur = j.key.currency1;
        Currency payCur = quoteCur;
        uint256 quoteIn = j.amountIn;
        uint256 pay;
        if (j.viaBtcb) {
            QuoteRoute memory r = _routes[Currency.unwrap(quoteCur)];
            (pay, quoteIn) = _hop(r.key, address(btcb), j.amountIn, r.limitToQuote);
            payCur = Currency.wrap(address(btcb));
        }
        BalanceDelta d = poolManager.swap(
            j.key,
            SwapParams({
                zeroForOne: false,
                // forge-lint: disable-next-line(unsafe-typecast)
                amountSpecified: -int256(quoteIn),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            j.referrer == address(0) ? bytes("") : abi.encode(j.referrer)
        );
        // the coin is currency0, its quote token currency1; a negative delta is owed to the pool
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 quoteUsed = uint256(uint128(-d.amount1()));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 out = uint256(uint128(d.amount0()));
        if (!j.viaBtcb) pay = quoteUsed;
        if (j.quote) revert QuoteResult(pay, out);

        _pay(payCur, j.payer, pay);
        // quote tokens bought on the route that the coin's pool did not take
        if (j.viaBtcb && quoteIn > quoteUsed) poolManager.take(quoteCur, j.refundTo, quoteIn - quoteUsed);
        poolManager.take(j.key.currency0, j.to, out);
        return abi.encode(pay, out);
    }

    function _sell(Job memory j) internal returns (bytes memory) {
        // already at the opening price: everything has been sold back, the pool can take nothing
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(j.key.toId());
        if (sqrtPriceX96 <= j.floor) {
            if (j.quote) revert QuoteResult(0, 0);
            return abi.encode(uint256(0), uint256(0));
        }
        BalanceDelta d = poolManager.swap(
            j.key,
            SwapParams({
                zeroForOne: true,
                // forge-lint: disable-next-line(unsafe-typecast)
                amountSpecified: -int256(j.amountIn),
                sqrtPriceLimitX96: j.floor
            }),
            // the referrer, then the seller: the wallet this router pulls the coins from
            abi.encode(j.referrer, j.payer)
        );
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 used = uint256(uint128(-d.amount0()));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 out = uint256(uint128(d.amount1()));
        Currency outCur = j.key.currency1;
        uint256 quoteLeft;
        if (j.viaBtcb && out != 0) {
            QuoteRoute memory r = _routes[Currency.unwrap(outCur)];
            uint256 quoteGot = out;
            uint256 quoteSpent;
            (quoteSpent, out) = _hop(r.key, Currency.unwrap(outCur), quoteGot, r.limitToBtcb);
            quoteLeft = quoteGot - quoteSpent;
        }
        if (j.quote) revert QuoteResult(used, out);

        _pay(j.key.currency0, j.payer, used);
        if (j.viaBtcb) {
            // quote tokens the route could not turn into BTCB go to the seller as they are
            if (quoteLeft != 0) poolManager.take(outCur, j.refundTo, quoteLeft);
            outCur = Currency.wrap(address(btcb));
        }
        if (out != 0) poolManager.take(outCur, j.to, out);
        return abi.encode(used, out);
    }

    /// @dev One exact-in swap of `amountIn` of `tokenIn` on a route pool; returns what went in and came out.
    function _hop(PoolKey memory key, address tokenIn, uint256 amountIn, uint160 limit)
        internal
        returns (uint256 spent, uint256 got)
    {
        bool zeroForOne = Currency.unwrap(key.currency0) == tokenIn;
        BalanceDelta d = poolManager.swap(
            key,
            // forge-lint: disable-next-line(unsafe-typecast)
            SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: limit}),
            ""
        );
        (int128 inDelta, int128 outDelta) = zeroForOne ? (d.amount0(), d.amount1()) : (d.amount1(), d.amount0());
        // forge-lint: disable-next-line(unsafe-typecast)
        spent = uint256(uint128(-inDelta));
        // forge-lint: disable-next-line(unsafe-typecast)
        got = uint256(uint128(outDelta));
    }

    /// @dev Settle `amount` of `cur` owed to the PoolManager, from this router or pulled from `payer`.
    function _pay(Currency cur, address payer, uint256 amount) internal {
        if (amount == 0) return;
        poolManager.sync(cur);
        if (payer == address(this)) IERC20(Currency.unwrap(cur)).safeTransfer(address(poolManager), amount);
        else IERC20(Currency.unwrap(cur)).safeTransferFrom(payer, address(poolManager), amount);
        poolManager.settle();
    }

    function _noLimit(bool zeroForOne) internal pure returns (uint160) {
        return zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
    }

    function _sweep(IERC20 token, address to) internal {
        uint256 left = token.balanceOf(address(this));
        if (left > 0) token.safeTransfer(to, left);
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
