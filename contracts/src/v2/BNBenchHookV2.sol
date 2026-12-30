// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary, toBeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {IFeeVaultV2} from "./interfaces/IFeeVaultV2.sol";
import {ISeatToken} from "./interfaces/ISeatToken.sol";

/// @title BNBenchHookV2
/// @notice Uniswap v4 hook on every pool of BNBench's second contract set (SPEC.md 4.9). A pool is one coin
///         (currency0) against its quote token (currency1: BTCB, or a token the coin is paired with).
///         On each buy and sell the hook charges the trading fee, always in the quote token:
///         - the creator's rate, 0 to 2%, chosen at launch;
///         - the protocol's 0.25% on top;
///         - optionally an anti-sniper surcharge on buys only, falling linearly to zero after launch
///           (75% creator, 25% protocol).
///         The creator's part is split by `buybackShareBps`: that share buys the coin back in the same swap
///         and locks it for good (owned by the dead address inside the PoolManager); the rest accrues to
///         the creator in the FeeVaultV2.
///         A pool may give long holders a lower sell fee (`sitterDiscountBps`): the creator's rate falls
///         with the seller's seat time, read from the coin itself, up to that share after 30 days. The
///         hook cannot see whose coins a swap sells, so it takes the seller's address only from a router
///         the owner has listed as naming it truthfully (BNBenchRouterV2 names the wallet it pulls the
///         coins from); through any other router a sell pays the full fee.
///         A swap may name a referrer in its hookData; the referrer earns a share of the protocol's part.
///         All of a pool's rates are fixed when it is created; nobody can change them afterwards.
///
///         What the hook itself guarantees for every pool on it, whichever launchpad created it:
///         - liquidity can never be removed (beforeRemoveLiquidity always reverts);
///         - only the pool's own launchpad can initialize it or add liquidity to it;
///         - no swap may end below the pool's opening price;
///         - the fee caps above.
///         The owner can list further launchpads, which can only create new pools under these rules, list
///         routers trusted to name a seller for the sitter discount, and set the referrers' share of the
///         protocol's part. Not upgradeable.
/// @dev    Fees are taken on whichever side of the swap is the quote token: in beforeSwap when it is the
///         specified amount, in afterSwap otherwise. During a swap the fee is minted to this hook as a
///         PoolManager ERC-6909 claim; `flush` turns claims into tokens in the FeeVaultV2.
contract BNBenchHookV2 is IHooks, IUnlockCallback, Ownable2Step {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;
    using CurrencyLibrary for Currency;

    uint16 public constant PROTOCOL_FEE_BPS = 25;
    uint16 public constant MAX_CREATOR_FEE_BPS = 200;
    uint16 public constant MAX_SNIPER_FEE_BPS = 5_000;
    uint32 public constant MAX_SNIPER_DURATION = 1 hours;
    /// @notice Referrers can get at most half of the protocol's part of a fee.
    uint16 public constant MAX_REFERRAL_SHARE_BPS = 5_000;
    /// @notice Seat time after which a seller gets a pool's whole sitter discount.
    uint256 public constant SITTER_FULL_AFTER = 30 days;
    /// @dev The protocol gets a quarter of the anti-sniper surcharge, the creator the rest.
    uint256 internal constant SNIPER_PROTOCOL_DIVISOR = 4;
    uint256 internal constant BPS = 10_000;
    /// @notice Owner of bought-back coins, as a PoolManager ERC-6909 balance. Nobody holds its key, so the
    ///         coins stay in the supply, backed 1:1 by Runes in custody, but can never move again.
    address public constant BUYBACK_SINK = 0x000000000000000000000000000000000000dEaD;

    /// @notice What a launchpad chooses for a new pool.
    struct PoolParams {
        uint16 creatorFeeBps;
        uint16 buybackShareBps;
        uint16 sitterDiscountBps;
        uint16 sniperFeeBps; // 0 = anti-sniper off
        uint32 sniperDuration;
    }

    struct PoolConfig {
        address token;
        uint16 creatorFeeBps;
        /// @dev Share of the creator's part of each fee that buys the coin back and locks it.
        uint16 buybackShareBps;
        /// @dev Largest share of the creator's rate waived for a seller seated SITTER_FULL_AFTER or longer.
        uint16 sitterDiscountBps;
        uint16 sniperFeeBps;
        uint32 sniperDuration;
        /// @dev The launchpad that registered the pool: the only one that may initialize or add liquidity.
        address launchpad;
        uint40 launchedAt;
        /// @dev The pool's opening price, where its only position starts: the floor.
        uint160 startSqrtPriceX96;
    }

    /// @dev Rates of one swap, in bps of the quote amount. total = creator + PROTOCOL_FEE_BPS + sniper.
    struct Rates {
        uint256 total;
        uint256 sniper;
    }

    IPoolManager public immutable poolManager;
    IFeeVaultV2 public immutable feeVault;

    /// @notice Launchpads allowed to register new pools.
    mapping(address launchpad => bool) public isLaunchpad;
    /// @notice Routers trusted to name the seller of a swap, for the sitter discount. A listed router must
    ///         name only the address it takes the sold coins from.
    mapping(address router => bool) public isSitterRouter;
    /// @notice Share of the protocol's part of a fee paid to the swap's referrer, in bps.
    uint16 public referralShareBps;

    mapping(PoolId => PoolConfig) internal _pools;

    /// @dev Fee taken in beforeSwap, read back in afterSwap of the same swap.
    uint256 private transient _beforeFee;
    /// @dev Quote tokens of this swap's fee to spend on the buyback, once the trade is done.
    uint256 private transient _buybackQuote;
    /// @dev Part of this swap's fee credited to the creator, for the Trade event.
    uint256 private transient _creatorPaid;

    error OnlyPoolManager();
    error OnlyLaunchpad();
    error ZeroAddress();
    error BadPool();
    error BadFees();
    error UnknownPool();
    error NotImplemented();
    /// @notice Liquidity on this hook's pools is locked for good.
    error LiquidityLocked();
    /// @notice The swap would leave the price below the pool's opening price (selling more than the
    ///         pool can take back). Sell less, or set the opening price as the swap's price limit.
    error BelowStartPrice();
    /// @notice A swap that names its quote-token amount stopped at its price limit before filling completely.
    error PartialFill();

    event LaunchpadSet(address indexed launchpad, bool allowed);
    event SitterRouterSet(address indexed router, bool allowed);
    event ReferralShareSet(uint16 bps);
    event Flushed(address indexed quote, uint256 amount);
    event PoolRegistered(
        PoolId indexed poolId,
        address indexed token,
        address indexed quote,
        address launchpad,
        uint16 creatorFeeBps,
        uint16 protocolFeeBps,
        uint16 buybackShareBps,
        uint16 sitterDiscountBps,
        uint16 sniperFeeBps,
        uint32 sniperDuration
    );
    /// @notice The pool spent `quoteAmount` of a trade's fee on `tokenAmount` coins, now locked as
    ///         BUYBACK_SINK's PoolManager balance. `sqrtPriceX96` is the pool price after it.
    event Buyback(address indexed token, uint256 quoteAmount, uint256 tokenAmount, uint160 sqrtPriceX96);
    /// @notice One buy or sell. `quoteAmount` is what the trader paid (buy) or received (sell), fee included
    ///         or deducted; `trader` is the transaction's sender; `creatorFee` is the part of `fee` credited
    ///         to the creator. `sqrtPriceX96` is the pool price after the trade.
    event Trade(
        address indexed token,
        address indexed trader,
        bool isBuy,
        uint256 tokenAmount,
        uint256 quoteAmount,
        uint256 fee,
        uint256 creatorFee,
        uint160 sqrtPriceX96
    );
    /// @notice `amount` of the pool's quote token, taken from the protocol's part, credited to `referrer`.
    event Referral(address indexed token, address indexed referrer, uint256 amount);

    /// @param owner_ lists launchpads and sets the referral share. Passed in, not msg.sender: the hook is
    ///        deployed through a CREATE2 factory so its address carries the permission bits.
    constructor(address owner_, address poolManager_, address feeVault_, uint16 referralShareBps_) Ownable(owner_) {
        if (poolManager_ == address(0) || feeVault_ == address(0)) revert ZeroAddress();
        if (referralShareBps_ > MAX_REFERRAL_SHARE_BPS) revert BadFees();
        poolManager = IPoolManager(poolManager_);
        feeVault = IFeeVaultV2(feeVault_);
        referralShareBps = referralShareBps_;
        Hooks.validateHookPermissions(IHooks(address(this)), permissions());
    }

    function permissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeRemoveLiquidity = true;
        p.beforeSwap = true;
        p.afterSwap = true;
        p.beforeSwapReturnDelta = true;
        p.afterSwapReturnDelta = true;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        _;
    }

    // ---------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------

    /// @notice Allow or stop a launchpad registering new pools. Existing pools are not affected either way.
    function setLaunchpad(address launchpad, bool allowed) external onlyOwner {
        if (launchpad == address(0)) revert ZeroAddress();
        isLaunchpad[launchpad] = allowed;
        emit LaunchpadSet(launchpad, allowed);
    }

    /// @notice Trust, or stop trusting, a router to name the seller of a swap. The most a wrong name can do
    ///         is give a sell the pool's sitter discount it had not earned.
    function setSitterRouter(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        isSitterRouter[router] = allowed;
        emit SitterRouterSet(router, allowed);
    }

    /// @notice Share of the protocol's part of each fee that goes to the swap's referrer.
    function setReferralShare(uint16 bps) external onlyOwner {
        if (bps > MAX_REFERRAL_SHARE_BPS) revert BadFees();
        referralShareBps = bps;
        emit ReferralShareSet(bps);
    }

    // ---------------------------------------------------------------------------------------------
    // Launchpads
    // ---------------------------------------------------------------------------------------------

    /// @notice Called by a listed launchpad just before it initializes a coin's pool. Registers the coin in
    ///         the fee vault with `creator` as the receiver of the creator's fees.
    function registerPool(PoolKey calldata key, PoolParams calldata p, address creator) external {
        if (!isLaunchpad[msg.sender]) revert OnlyLaunchpad();
        if (address(key.hooks) != address(this) || key.fee != 0) revert BadPool();
        if (
            p.creatorFeeBps > MAX_CREATOR_FEE_BPS || p.buybackShareBps > BPS || p.sitterDiscountBps > BPS
                || p.sniperFeeBps > MAX_SNIPER_FEE_BPS || p.sniperDuration > MAX_SNIPER_DURATION
                || (p.sniperFeeBps != 0 && p.sniperDuration == 0)
        ) revert BadFees();
        PoolId id = key.toId();
        if (_pools[id].token != address(0)) revert BadPool();
        address token = Currency.unwrap(key.currency0);
        address quote = Currency.unwrap(key.currency1);
        _pools[id] = PoolConfig({
            token: token,
            creatorFeeBps: p.creatorFeeBps,
            buybackShareBps: p.buybackShareBps,
            sitterDiscountBps: p.sitterDiscountBps,
            sniperFeeBps: p.sniperFeeBps,
            sniperDuration: p.sniperDuration,
            launchpad: msg.sender,
            launchedAt: uint40(block.timestamp),
            startSqrtPriceX96: 0 // set in beforeInitialize
        });
        // reverts if the token already has a pool on this hook: one coin, one pool
        feeVault.registerToken(token, creator, quote);
        emit PoolRegistered(
            id,
            token,
            quote,
            msg.sender,
            p.creatorFeeBps,
            PROTOCOL_FEE_BPS,
            p.buybackShareBps,
            p.sitterDiscountBps,
            p.sniperFeeBps,
            p.sniperDuration
        );
    }

    // ---------------------------------------------------------------------------------------------
    // Fees out
    // ---------------------------------------------------------------------------------------------

    /// @notice Move all of this hook's fee claims in `quote` out of the PoolManager into the FeeVaultV2.
    ///         Anyone may call it.
    function flush(address quote) external returns (uint256 amount) {
        amount = poolManager.balanceOf(address(this), Currency.wrap(quote).toId());
        if (amount == 0) return 0;
        poolManager.unlock(abi.encode(quote, amount));
        emit Flushed(quote, amount);
    }

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (address quote, uint256 amount) = abi.decode(data, (address, uint256));
        Currency c = Currency.wrap(quote);
        poolManager.burn(address(this), c.toId(), amount);
        poolManager.take(c, address(feeVault), amount);
        return "";
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function poolConfig(PoolId id) external view returns (PoolConfig memory) {
        return _pools[id];
    }

    /// @notice Fee rate a buy or sell pays right now, before any sitter discount, and the anti-sniper part
    ///         of it, in bps.
    function currentFeeBps(PoolId id, bool isBuy) external view returns (uint256 totalBps, uint256 sniperBps) {
        PoolConfig memory c = _pools[id];
        if (c.token == address(0)) revert UnknownPool();
        Rates memory r = _rates(c, isBuy, address(0), address(0), 0);
        return (r.total, r.sniper);
    }

    /// @notice Fee rate `seller` would pay right now on a sell of `tokenAmount` coins from its own wallet
    ///         through a listed router, sitter discount included, in bps.
    function sellFeeBps(PoolId id, address seller, uint256 tokenAmount) external view returns (uint256 totalBps) {
        PoolConfig memory c = _pools[id];
        if (c.token == address(0)) revert UnknownPool();
        return _rates(c, false, address(0), seller, tokenAmount).total;
    }

    // ---------------------------------------------------------------------------------------------
    // Hook callbacks
    // ---------------------------------------------------------------------------------------------

    function beforeInitialize(address sender, PoolKey calldata key, uint160 sqrtPriceX96)
        external
        onlyPoolManager
        returns (bytes4)
    {
        PoolConfig storage c = _pools[key.toId()];
        if (c.token == address(0) || sender != c.launchpad) revert OnlyLaunchpad();
        c.startSqrtPriceX96 = sqrtPriceX96;
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address sender, PoolKey calldata key, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        address launchpad = _pools[key.toId()].launchpad;
        if (launchpad == address(0) || sender != launchpad) revert OnlyLaunchpad();
        return IHooks.beforeAddLiquidity.selector;
    }

    /// @dev Also reached by a zero-liquidity "poke". Nothing can be taken out of a pool on this hook.
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert LiquidityLocked();
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolConfig memory c = _pools[key.toId()];
        if (c.token == address(0)) revert UnknownPool();
        bool isBuy = !params.zeroForOne;
        bool exactInput = params.amountSpecified < 0;
        _buybackQuote = 0;
        _creatorPaid = 0;
        _beforeFee = 0;
        // The quote token is the specified side for exact-in buys and exact-out sells: charge it here.
        if (isBuy != exactInput) return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);

        // An exact-out sell names the quote amount, not the coins: no sitter discount on this path.
        Rates memory r = _rates(c, isBuy, sender, address(0), 0);
        uint256 amount = exactInput ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        // exact in: a share of what the buyer pays; exact out: on top of what the seller receives
        uint256 fee = exactInput
            ? Math.mulDiv(amount, r.total, BPS, Math.Rounding.Ceil)
            : Math.mulDiv(amount, r.total, BPS - r.total, Math.Rounding.Ceil);
        _collect(key, c, fee, r, hookData);
        _beforeFee = fee;
        // forge-lint: disable-next-line(unsafe-typecast)
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(fee)), 0), 0);
    }

    function afterSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata hookData
    ) external onlyPoolManager returns (bytes4, int128) {
        bool isBuy = !params.zeroForOne;
        uint256 fee;
        int128 hookDelta;
        if (isBuy == (params.amountSpecified < 0)) {
            fee = _beforeFee;
            // The quote token was the specified side and its fee is already taken on the whole amount: the
            // pool must have swapped all of the rest (exact-in buy: amount - fee in; exact-out sell:
            // amount + fee out).
            uint256 amount = isBuy ? uint256(-params.amountSpecified) - fee : uint256(params.amountSpecified) + fee;
            if (_abs(delta.amount1()) != amount) revert PartialFill();
        } else {
            fee = _afterFee(key, isBuy, sender, delta, hookData);
            // forge-lint: disable-next-line(unsafe-typecast)
            hookDelta = int128(int256(fee));
        }
        _closeTrade(key, isBuy, delta, fee);

        uint256 buy = _buybackQuote;
        if (buy != 0) {
            _buybackQuote = 0;
            _buyback(key, buy);
        }
        return (IHooks.afterSwap.selector, hookDelta);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    /// @dev Fee when the quote token is the unspecified side (exact-out buy: what goes in; exact-in sell:
    ///      what comes out). `delta` is the pool's side of the swap before this hook's fee. An exact-in sell
    ///      is the one path where the coin amount is known, so the seller's sitter discount applies here.
    function _afterFee(PoolKey calldata key, bool isBuy, address sender, BalanceDelta delta, bytes calldata hookData)
        internal
        returns (uint256 fee)
    {
        PoolConfig memory c = _pools[key.toId()];
        Rates memory r =
            _rates(c, isBuy, sender, isBuy ? address(0) : _seller(sender, hookData), _abs(delta.amount0()));
        uint256 quoteAmount = _abs(delta.amount1());
        fee = isBuy
            ? Math.mulDiv(quoteAmount, r.total, BPS - r.total, Math.Rounding.Ceil)
            : Math.mulDiv(quoteAmount, r.total, BPS, Math.Rounding.Ceil);
        _collect(key, c, fee, r, hookData);
    }

    /// @dev Enforce the price floor (every swap ends here) and emit the trade.
    function _closeTrade(PoolKey calldata key, bool isBuy, BalanceDelta delta, uint256 fee) internal {
        PoolId id = key.toId();
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(id);
        if (sqrtPriceX96 < _pools[id].startSqrtPriceX96) revert BelowStartPrice();
        uint256 quoteAmount = _abs(delta.amount1());
        emit Trade(
            Currency.unwrap(key.currency0),
            // solhint-disable-next-line avoid-tx-origin
            tx.origin,
            isBuy,
            _abs(delta.amount0()),
            isBuy ? quoteAmount + fee : quoteAmount - fee,
            fee,
            _creatorPaid,
            sqrtPriceX96
        );
    }

    /// @dev The rates of one swap. `seller` and `tokenAmount` are set only for a sell whose coin amount is
    ///      known (exact-in): that is where a sitter discount can apply. The pool's own launchpad pays no
    ///      anti-sniper surcharge (its dev buy at launch).
    function _rates(PoolConfig memory c, bool isBuy, address sender, address seller, uint256 tokenAmount)
        internal
        view
        returns (Rates memory r)
    {
        uint256 creator = c.creatorFeeBps;
        if (seller != address(0) && c.sitterDiscountBps != 0 && creator != 0) {
            creator -= _sitterWaiver(c, seller, tokenAmount);
        }
        r.total = creator + PROTOCOL_FEE_BPS;
        if (isBuy && c.sniperFeeBps != 0 && sender != c.launchpad) {
            uint256 elapsed = block.timestamp - c.launchedAt;
            if (elapsed < c.sniperDuration) {
                r.sniper = uint256(c.sniperFeeBps) * (c.sniperDuration - elapsed) / c.sniperDuration;
                r.total += r.sniper;
            }
        }
    }

    /// @dev Bps of the creator's rate waived for `seller`: grows linearly with its seat time, read from the
    ///      coin, to `creatorFeeBps * sitterDiscountBps / 10,000` after SITTER_FULL_AFTER. Zero unless the
    ///      seller's wallet holds at least the coins being sold (the router pulls them after the swap).
    ///      Any failed or odd read counts as no discount.
    function _sitterWaiver(PoolConfig memory c, address seller, uint256 tokenAmount) internal view returns (uint256) {
        (bool ok, bytes memory ret) = c.token.staticcall(abi.encodeCall(ISeatToken.seatedSince, (seller)));
        if (!ok || ret.length != 32) return 0;
        uint256 since = abi.decode(ret, (uint256));
        if (since == 0 || since >= block.timestamp) return 0;
        (ok, ret) = c.token.staticcall(abi.encodeCall(IERC20.balanceOf, (seller)));
        if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) < tokenAmount) return 0;
        uint256 seat = block.timestamp - since;
        if (seat > SITTER_FULL_AFTER) seat = SITTER_FULL_AFTER;
        return uint256(c.creatorFeeBps) * c.sitterDiscountBps * seat / (BPS * SITTER_FULL_AFTER);
    }

    /// @dev Keep the fee as a PoolManager claim in the quote token and credit the split in the vault:
    ///      protocol (less the referrer's share), creator, and the buyback part, which afterSwap spends.
    function _collect(PoolKey calldata key, PoolConfig memory c, uint256 fee, Rates memory r, bytes calldata hookData)
        internal
    {
        if (fee == 0) return;
        poolManager.mint(address(this), key.currency1.toId(), fee);
        uint256 protocolAmount =
            fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + r.sniper) / (r.total * SNIPER_PROTOCOL_DIVISOR);
        uint256 creatorPart = fee - protocolAmount;
        uint256 buybackAmount = creatorPart * c.buybackShareBps / BPS;
        uint256 creatorAmount = creatorPart - buybackAmount;

        address referrer = _referrer(hookData);
        uint256 referralAmount = referrer == address(0) ? 0 : protocolAmount * referralShareBps / BPS;
        if (referralAmount == 0) referrer = address(0);

        feeVault.accrue(c.token, creatorAmount, protocolAmount - referralAmount, referrer, referralAmount);
        _buybackQuote = buybackAmount;
        _creatorPaid = creatorAmount;
        if (referralAmount != 0) emit Referral(c.token, referrer, referralAmount);
    }

    /// @dev hookData is one word (the referrer) or two (the referrer, then the seller); anything else is
    ///      ignored. The referrer may be zero.
    function _referrer(bytes calldata hookData) internal pure returns (address) {
        if (hookData.length != 32 && hookData.length != 64) return address(0);
        return _asAddress(uint256(bytes32(hookData[:32])));
    }

    /// @dev The seller named in a two-word hookData, taken only from a router listed as trusted to name it.
    function _seller(address sender, bytes calldata hookData) internal view returns (address) {
        if (hookData.length != 64 || !isSitterRouter[sender]) return address(0);
        return _asAddress(uint256(bytes32(hookData[32:])));
    }

    function _asAddress(uint256 word) internal pure returns (address) {
        if (word >> 160 != 0) return address(0);
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(word));
    }

    /// @dev Buy the coin with `amount` of this hook's fee claim and lock what it buys. The PoolManager does
    ///      not call a hook for its own swaps, so this one pays no fee and passes no guard; it only raises
    ///      the price. The hook settles what it owes by burning that much of its claim.
    function _buyback(PoolKey calldata key, uint256 amount) internal {
        BalanceDelta d = poolManager.swap(
            key,
            // forge-lint: disable-next-line(unsafe-typecast)
            SwapParams({zeroForOne: false, amountSpecified: -int256(amount), sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            ""
        );
        uint256 spent = _abs(d.amount1());
        uint256 got = _abs(d.amount0());
        poolManager.burn(address(this), key.currency1.toId(), spent);
        // The coins are credited to the dead address as a PoolManager ERC-6909 balance rather than moved:
        // mid-swap the PoolManager may not hold them yet (a seller pays in after the swap), and a claim
        // owned by an address nobody controls can never be redeemed. They stay in the PoolManager forever.
        if (got != 0) poolManager.mint(BUYBACK_SINK, key.currency0.toId(), got);
        // A buy too small to move a whole token wei leaves quote tokens unspent: they stay a claim and are
        // flushed to the vault with the protocol's share.
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(key.toId());
        emit Buyback(Currency.unwrap(key.currency0), spent, got, sqrtPriceX96);
    }

    function _abs(int128 x) internal pure returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return x < 0 ? uint256(uint128(-x)) : uint256(uint128(x));
    }

    // ---------------------------------------------------------------------------------------------
    // Unused callbacks: their permission bits are off, so the PoolManager never calls them.
    // ---------------------------------------------------------------------------------------------

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert NotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotImplemented();
    }
}
