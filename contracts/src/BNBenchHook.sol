// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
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
import {IFeeVault} from "./interfaces/IFeeVault.sol";

/// @title BNBenchHook
/// @notice Uniswap v4 hook on every BNBench coin/BTCB pool (SPEC.md 4.3). It charges the trading fee on
///         each buy and sell, always in BTCB, and pays it to the FeeVault for the coin's creator and the
///         protocol:
///         - the creator's rate, 0 to 2%, chosen at launch;
///         - the protocol's 0.25% on top;
///         - optionally an anti-sniper surcharge on buys only, which starts at `sniperFeeBps` when the pool
///           opens and falls linearly to zero over `sniperDuration` seconds. The creator turns it on or off
///           at launch; 75% of it goes to the creator and 25% to the protocol.
///         All rates are fixed per pool when it is created; nobody can change them afterwards.
///         A pool can instead be a buyback pool (chosen at launch): the creator's part of every fee then
///         buys the coin in the same swap, and the coins are locked for good (owned by the dead address). Holders gain
///         from a shrinking float instead of the creator being paid.
///         Only the launchpad can create pools on this hook or add liquidity to them, so every pool has
///         exactly one position: the coin's whole supply, locked in the launchpad forever.
///         Two guards keep the pool honest for every router:
///         - the price can never end below the opening price. There is no liquidity down there, so a
///           swap that went below it would trade nothing and only leave a meaningless price behind;
///         - a swap whose BTCB side is the specified amount must fill completely, because its fee is
///           charged on the whole amount before the swap runs.
/// @dev    The pool is coin (currency0) / BTCB (currency1). The fee is taken from whichever side of the
///         swap is BTCB: in beforeSwap when BTCB is the specified amount, in afterSwap otherwise.
///         During a swap the fee is minted to this hook as a PoolManager ERC-6909 claim (no token moves, so
///         it works with any router and in quotes); `flush` turns the claims into BTCB in the FeeVault, and
///         the FeeVault calls it before paying out.
contract BNBenchHook is IHooks, IUnlockCallback {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;
    using CurrencyLibrary for Currency;

    uint16 public constant PROTOCOL_FEE_BPS = 25;
    uint16 public constant MAX_CREATOR_FEE_BPS = 200;
    uint16 public constant MAX_SNIPER_FEE_BPS = 5_000;
    uint32 public constant MAX_SNIPER_DURATION = 1 hours;
    /// @dev The protocol gets a quarter of the anti-sniper surcharge, the creator the rest.
    uint256 internal constant SNIPER_PROTOCOL_DIVISOR = 4;
    uint256 internal constant BPS = 10_000;
    /// @notice Owner of bought-back coins, as a PoolManager ERC-6909 balance. Nobody holds its key, so the
    ///         coins stay in the supply, backed 1:1 by Runes in custody, but can never move again.
    address public constant BUYBACK_SINK = 0x000000000000000000000000000000000000dEaD;

    struct PoolConfig {
        address token;
        uint16 creatorFeeBps;
        uint16 sniperFeeBps; // 0 = anti-sniper off
        uint32 sniperDuration;
        uint40 launchedAt;
        /// @dev The pool's opening price, where its only position starts: the floor.
        uint160 startSqrtPriceX96;
        /// @dev The creator fee buys the coin back (true) instead of paying the creator.
        bool buyback;
    }

    IPoolManager public immutable poolManager;
    address public immutable btcb;
    IFeeVault public immutable feeVault;
    address public immutable deployer;
    address public launchpad;

    mapping(PoolId => PoolConfig) internal _pools;

    /// @dev Fee taken in beforeSwap, read back in afterSwap of the same swap.
    uint256 private transient _beforeFee;
    /// @dev BTCB of this swap's fee to spend on the buyback, once the trade is done.
    uint256 private transient _buybackBtcb;

    error OnlyPoolManager();
    error OnlyLaunchpad();
    error OnlyDeployer();
    error AlreadySet();
    error ZeroAddress();
    error BadPool();
    error BadFees();
    error UnknownPool();
    error NotImplemented();
    /// @notice The swap would leave the price below the pool's opening price (selling more than the
    ///         pool can take back). Sell less, or set the opening price as the swap's price limit.
    error BelowStartPrice();
    /// @notice A swap that names its BTCB amount stopped at its price limit before filling completely.
    error PartialFill();

    event LaunchpadSet(address launchpad);
    event Flushed(uint256 amount);
    event PoolRegistered(
        PoolId indexed poolId,
        address indexed token,
        uint16 creatorFeeBps,
        uint16 protocolFeeBps,
        uint16 sniperFeeBps,
        uint32 sniperDuration,
        bool buyback
    );
    /// @notice A buyback pool spent `btcbAmount` of a trade's fee on `tokenAmount` coins, now locked as
    ///         BUYBACK_SINK's PoolManager balance. `sqrtPriceX96` is the pool price after it.
    event Buyback(address indexed token, uint256 btcbAmount, uint256 tokenAmount, uint160 sqrtPriceX96);
    /// @notice One buy or sell. `btcbAmount` is what the trader paid (buy) or received (sell), fee included
    ///         or deducted; `trader` is the transaction's sender. `sqrtPriceX96` is the pool price after it.
    event Trade(
        address indexed token,
        address indexed trader,
        bool isBuy,
        uint256 tokenAmount,
        uint256 btcbAmount,
        uint256 fee,
        uint256 creatorFee,
        uint160 sqrtPriceX96
    );

    /// @param deployer_ the account allowed to call setLaunchpad once. Not msg.sender: the hook is
    ///        deployed through a CREATE2 factory so its address carries the permission bits.
    constructor(address poolManager_, address btcb_, address feeVault_, address deployer_) {
        if (poolManager_ == address(0) || btcb_ == address(0) || feeVault_ == address(0)) revert ZeroAddress();
        if (deployer_ == address(0)) revert ZeroAddress();
        poolManager = IPoolManager(poolManager_);
        btcb = btcb_;
        feeVault = IFeeVault(feeVault_);
        deployer = deployer_;
        Hooks.validateHookPermissions(IHooks(address(this)), permissions());
    }

    function permissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeSwap = true;
        p.afterSwap = true;
        p.beforeSwapReturnDelta = true;
        p.afterSwapReturnDelta = true;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        _;
    }

    /// @notice One-time wiring by the deploying account, right after the launchpad exists.
    function setLaunchpad(address lp) external {
        if (msg.sender != deployer) revert OnlyDeployer();
        if (launchpad != address(0)) revert AlreadySet();
        if (lp == address(0)) revert ZeroAddress();
        launchpad = lp;
        emit LaunchpadSet(lp);
    }

    /// @notice Called by the launchpad just before it initializes a coin's pool.
    function registerPool(
        PoolKey calldata key,
        uint16 creatorFeeBps,
        uint16 sniperFeeBps,
        uint32 sniperDuration,
        bool buyback
    ) external {
        if (msg.sender != launchpad) revert OnlyLaunchpad();
        if (Currency.unwrap(key.currency1) != btcb || address(key.hooks) != address(this)) revert BadPool();
        if (
            creatorFeeBps > MAX_CREATOR_FEE_BPS || sniperFeeBps > MAX_SNIPER_FEE_BPS
                || sniperDuration > MAX_SNIPER_DURATION || (sniperFeeBps != 0 && sniperDuration == 0)
        ) revert BadFees();
        PoolId id = key.toId();
        if (_pools[id].token != address(0)) revert BadPool();
        address token = Currency.unwrap(key.currency0);
        _pools[id] = PoolConfig({
            token: token,
            creatorFeeBps: creatorFeeBps,
            sniperFeeBps: sniperFeeBps,
            sniperDuration: sniperDuration,
            launchedAt: uint40(block.timestamp),
            startSqrtPriceX96: 0, // set in beforeInitialize
            buyback: buyback
        });
        emit PoolRegistered(id, token, creatorFeeBps, PROTOCOL_FEE_BPS, sniperFeeBps, sniperDuration, buyback);
    }

    /// @notice Move all fee claims out of the PoolManager into the FeeVault as BTCB. Anyone may call it.
    function flush() external returns (uint256 amount) {
        amount = poolManager.balanceOf(address(this), Currency.wrap(btcb).toId());
        if (amount == 0) return 0;
        poolManager.unlock(abi.encode(amount));
        emit Flushed(amount);
    }

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        uint256 amount = abi.decode(data, (uint256));
        Currency c = Currency.wrap(btcb);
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

    /// @notice Fee rate a buy or sell pays right now, and the anti-sniper part of it, in bps.
    function currentFeeBps(PoolId id, bool isBuy) external view returns (uint256 totalBps, uint256 sniperBps) {
        PoolConfig memory c = _pools[id];
        if (c.token == address(0)) revert UnknownPool();
        return _feeBps(c, isBuy, address(0));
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
        if (sender != launchpad || c.token == address(0)) revert OnlyLaunchpad();
        c.startSqrtPriceX96 = sqrtPriceX96;
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address sender, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != launchpad) revert OnlyLaunchpad();
        return IHooks.beforeAddLiquidity.selector;
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolConfig memory c = _pools[key.toId()];
        bool isBuy = !params.zeroForOne;
        bool exactInput = params.amountSpecified < 0;
        _buybackBtcb = 0;
        // BTCB is the specified side for exact-in buys and exact-out sells: charge it here.
        if (isBuy != exactInput) {
            _beforeFee = 0;
            return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        }
        (uint256 total, uint256 sniper) = _feeBps(c, isBuy, sender);
        uint256 amount = exactInput ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        // exact in: a share of what the buyer pays; exact out: on top of what the seller receives
        uint256 fee = exactInput
            ? Math.mulDiv(amount, total, BPS, Math.Rounding.Ceil)
            : Math.mulDiv(amount, total, BPS - total, Math.Rounding.Ceil);
        _collect(c, fee, total, sniper);
        _beforeFee = fee;
        // forge-lint: disable-next-line(unsafe-typecast)
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(fee)), 0), 0);
    }

    function afterSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata
    ) external onlyPoolManager returns (bytes4, int128) {
        PoolId id = key.toId();
        bool isBuy = !params.zeroForOne;
        uint256 fee;
        int128 hookDelta;
        if (isBuy == (params.amountSpecified < 0)) {
            fee = _beforeFee;
            // BTCB was the specified side and its fee is already taken on the whole amount: the pool
            // must have swapped all of the rest (exact-in buy: amount - fee in; exact-out sell: amount + fee out).
            uint256 amount = isBuy ? uint256(-params.amountSpecified) - fee : uint256(params.amountSpecified) + fee;
            if (_abs(delta.amount1()) != amount) revert PartialFill();
        } else {
            // BTCB is the unspecified side (exact-out buy: what goes in; exact-in sell: what comes out).
            // delta is the pool's side of the swap before this hook's fee: positive = paid to the swapper.
            fee = _afterFee(id, isBuy, sender, _abs(delta.amount1()));
            // forge-lint: disable-next-line(unsafe-typecast)
            hookDelta = int128(int256(fee));
        }
        _emitTrade(id, sender, isBuy, delta, fee);
        uint256 buy = _buybackBtcb;
        if (buy != 0) {
            _buybackBtcb = 0;
            _buyback(key, buy);
        }
        return (IHooks.afterSwap.selector, hookDelta);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    /// @dev Total fee rate and its anti-sniper part. The launchpad's own dev buy at launch pays no surcharge.
    function _feeBps(PoolConfig memory c, bool isBuy, address sender)
        internal
        view
        returns (uint256 total, uint256 sniper)
    {
        total = uint256(c.creatorFeeBps) + PROTOCOL_FEE_BPS;
        if (isBuy && c.sniperFeeBps != 0 && sender != launchpad) {
            uint256 elapsed = block.timestamp - c.launchedAt;
            if (elapsed < c.sniperDuration) {
                sniper = uint256(c.sniperFeeBps) * (c.sniperDuration - elapsed) / c.sniperDuration;
                total += sniper;
            }
        }
    }

    function _afterFee(PoolId id, bool isBuy, address sender, uint256 btcbAmount) internal returns (uint256 fee) {
        PoolConfig memory c = _pools[id];
        (uint256 total, uint256 sniper) = _feeBps(c, isBuy, sender);
        fee = isBuy
            ? Math.mulDiv(btcbAmount, total, BPS - total, Math.Rounding.Ceil)
            : Math.mulDiv(btcbAmount, total, BPS, Math.Rounding.Ceil);
        _collect(c, fee, total, sniper);
    }

    /// @dev Also enforces the price floor: every swap ends here.
    function _emitTrade(PoolId id, address sender, bool isBuy, BalanceDelta delta, uint256 fee) internal {
        PoolConfig memory c = _pools[id];
        (uint256 total, uint256 sniper) = _feeBps(c, isBuy, sender);
        uint256 btcbAmount = _abs(delta.amount1());
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(id);
        if (sqrtPriceX96 < c.startSqrtPriceX96) revert BelowStartPrice();
        emit Trade(
            c.token,
            // solhint-disable-next-line avoid-tx-origin
            tx.origin,
            isBuy,
            _abs(delta.amount0()),
            isBuy ? btcbAmount + fee : btcbAmount - fee,
            fee,
            c.buyback ? 0 : fee - _protocolPart(fee, total, sniper),
            sqrtPriceX96
        );
    }

    function _protocolPart(uint256 fee, uint256 total, uint256 sniper) internal pure returns (uint256) {
        return fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper) / (total * SNIPER_PROTOCOL_DIVISOR);
    }

    /// @dev Keep the fee as a PoolManager claim and credit the split in the FeeVault. On a buyback pool the
    ///      creator part is not credited: afterSwap spends it on the coin.
    function _collect(PoolConfig memory c, uint256 fee, uint256 total, uint256 sniper) internal {
        if (fee == 0) return;
        poolManager.mint(address(this), Currency.wrap(btcb).toId(), fee);
        uint256 protocolAmount = _protocolPart(fee, total, sniper);
        if (c.buyback) {
            _buybackBtcb = fee - protocolAmount;
            feeVault.accrue(c.token, 0, protocolAmount);
        } else {
            feeVault.accrue(c.token, fee - protocolAmount, protocolAmount);
        }
    }

    /// @dev Buy the coin with `amount` BTCB of this hook's fee claim and lock what it buys. The PoolManager
    ///      does not call a hook for its own swaps, so this one pays no fee and passes no guard; it only
    ///      raises the price. The hook settles the BTCB it owes by burning that much of its claim.
    function _buyback(PoolKey calldata key, uint256 amount) internal {
        BalanceDelta d = poolManager.swap(
            key,
            // forge-lint: disable-next-line(unsafe-typecast)
            SwapParams({zeroForOne: false, amountSpecified: -int256(amount), sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            ""
        );
        uint256 spent = _abs(d.amount1());
        uint256 got = _abs(d.amount0());
        poolManager.burn(address(this), Currency.wrap(btcb).toId(), spent);
        // The coins are credited to the dead address as a PoolManager ERC-6909 balance rather than moved:
        // mid-swap the PoolManager may not hold them yet (a seller pays in after the swap), and a claim
        // owned by an address nobody controls can never be redeemed. They stay in the PoolManager forever.
        if (got != 0) poolManager.mint(BUYBACK_SINK, key.currency0.toId(), got);
        // A buy too small to move a whole token wei leaves BTCB unspent: it stays a claim and is flushed to
        // the FeeVault with the protocol's share.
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

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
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
