// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {RuneTokenV2} from "./RuneTokenV2.sol";
import {BNBenchHookV2} from "./BNBenchHookV2.sol";
import {LaunchMath} from "../lib/LaunchMath.sol";
import {Constants} from "../lib/Constants.sol";
import {IRuneLaunchpadV2} from "./interfaces/IRuneLaunchpadV2.sol";

/// @title RuneLaunchpadV2
/// @notice Creates BNBench coins of the second contract set straight onto Uniswap v4 (SPEC.md 4.9). In one
///         transaction it deploys the token, opens its pool against the chosen quote token on the
///         BNBenchHookV2 at the chosen starting price, and puts the whole supply in as a single one-sided
///         position from that price up. The starting price is the coin's depth: the creator picks it in
///         the ticket. This contract owns the position and has no function that removes it; the hook
///         refuses any removal as well. The creator may buy first in the same transaction (dev buy).
/// @dev    The token must sort below its quote token (currency0) so the position is in range from the
///         first block; the backend picks a salt that gives such an address.
contract RuneLaunchpadV2 is IRuneLaunchpadV2, IUnlockCallback, Ownable2Step, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    bytes32 public constant TICKET_TYPEHASH = keccak256(
        "LaunchTicket(address creator,string name,string symbol,bytes32 metadataHash,bytes32 salt,uint256 etchFeeWei,uint256 deadline,address quote,int24 startTick,uint16 creatorFeeBps,uint16 buybackShareBps,uint16 sitterDiscountBps,bool antiSniper)"
    );
    /// @notice LP fee is zero: the hook charges the whole trading fee, in the quote token.
    uint24 public constant LP_FEE = 0;
    int24 public constant TICK_SPACING = 200;
    /// @notice Outer bounds for any quote token's starting ticks. Above the upper one the single position
    ///         would exceed the PoolManager's liquidity limit per tick.
    int24 public constant MIN_START_TICK = -400_000;
    int24 public constant MAX_START_TICK = 300_000;

    struct Quote {
        bool allowed;
        int24 minStartTick;
        int24 maxStartTick;
    }

    IPoolManager public immutable poolManager;
    BNBenchHookV2 public immutable hook;

    address public ticketSigner;
    address public etchTreasury;
    /// @notice Routers allowed to call createToken on the creator's behalf (BNB launches).
    mapping(address router => bool) public isRouter;
    /// @notice Tokens a coin may be priced in, each with the range its starting tick must be in.
    mapping(address token => Quote) public quotes;
    /// @notice Anti-sniper settings for new launches that turn it on.
    uint16 public sniperFeeBps = 2_500;
    uint32 public sniperDuration = 300;

    mapping(address token => Coin) internal _coins;
    mapping(bytes32 salt => bool) public usedSalt;

    struct Callback {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        address payer;
        address recipient;
        uint256 devBuyQuote;
        uint256 minTokensOut;
    }

    error InvalidTicket();
    error TicketExpired();
    error SaltUsed();
    error NotCreator();
    error WrongEtchFee();
    error EtchFeeTransferFailed();
    error QuoteNotAllowed();
    error BadStartTick();
    error TokenOrder();
    error Slippage();
    error OnlyPoolManager();
    error BadParams();
    error ZeroAddress();

    event TicketSignerSet(address signer);
    event EtchTreasurySet(address treasury);
    event RouterSet(address indexed router, bool allowed);
    event QuoteSet(address indexed token, bool allowed, int24 minStartTick, int24 maxStartTick);
    event SniperParamsSet(uint16 sniperFeeBps, uint32 sniperDuration);

    constructor(address owner_, address poolManager_, address hook_, address ticketSigner_, address etchTreasury_)
        Ownable(owner_)
        EIP712("BNBench Launchpad", "4")
    {
        if (poolManager_ == address(0) || hook_ == address(0)) revert ZeroAddress();
        if (ticketSigner_ == address(0) || etchTreasury_ == address(0)) revert ZeroAddress();
        poolManager = IPoolManager(poolManager_);
        hook = BNBenchHookV2(hook_);
        ticketSigner = ticketSigner_;
        etchTreasury = etchTreasury_;
    }

    // ---------------------------------------------------------------------------------------------
    // Launch
    // ---------------------------------------------------------------------------------------------

    /// @notice Create a coin from a backend-signed ticket, pay the etch fee in BNB, open its pool and
    ///         optionally dev-buy with `devBuyQuote` of the ticket's quote token pulled from the caller.
    ///         Dev-buy tokens go to `t.creator`.
    function createToken(LaunchTicket calldata t, bytes calldata sig, uint256 devBuyQuote, uint256 minTokensOut)
        external
        payable
        nonReentrant
        returns (address token)
    {
        if (msg.sender != t.creator && !isRouter[msg.sender]) revert NotCreator();
        if (block.timestamp > t.deadline) revert TicketExpired();
        if (usedSalt[t.salt]) revert SaltUsed();
        if (!SignatureChecker.isValidSignatureNow(ticketSigner, ticketDigest(t), sig)) revert InvalidTicket();
        if (msg.value != t.etchFeeWei) revert WrongEtchFee();
        Quote memory q = quotes[t.quote];
        if (!q.allowed) revert QuoteNotAllowed();
        if (t.startTick < q.minStartTick || t.startTick > q.maxStartTick || t.startTick % TICK_SPACING != 0) {
            revert BadStartTick();
        }
        usedSalt[t.salt] = true;

        token = address(new RuneTokenV2{salt: t.salt}(t.name, t.symbol));
        if (uint160(token) >= uint160(t.quote)) revert TokenOrder();
        emit TokenCreated(token, t.creator, t.salt, t.name, t.symbol, t.metadataHash, t.etchFeeWei);

        _openPool(token, t, msg.sender, devBuyQuote, minTokensOut);

        if (msg.value > 0) {
            (bool ok,) = etchTreasury.call{value: msg.value}("");
            if (!ok) revert EtchFeeTransferFailed();
        }
    }

    function _openPool(address token, LaunchTicket calldata t, address payer, uint256 devBuyQuote, uint256 minOut)
        internal
    {
        Callback memory c;
        c.key = _key(token, t.quote);
        c.tickLower = t.startTick;
        c.tickUpper = TickMath.maxUsableTick(TICK_SPACING);
        c.payer = payer;
        c.recipient = t.creator;
        c.devBuyQuote = devBuyQuote;
        c.minTokensOut = minOut;

        // the hook checks the fee caps and registers the coin in the fee vault
        hook.registerPool(
            c.key,
            BNBenchHookV2.PoolParams({
                creatorFeeBps: t.creatorFeeBps,
                buybackShareBps: t.buybackShareBps,
                sitterDiscountBps: t.sitterDiscountBps,
                sniperFeeBps: t.antiSniper ? sniperFeeBps : 0,
                sniperDuration: t.antiSniper ? sniperDuration : 0
            }),
            t.creator
        );

        uint160 sqrtStart = TickMath.getSqrtPriceAtTick(c.tickLower);
        poolManager.initialize(c.key, sqrtStart);
        c.liquidity = LaunchMath.liquidityForAmount0(
            sqrtStart, TickMath.getSqrtPriceAtTick(c.tickUpper), Constants.TOTAL_SUPPLY
        );

        bytes32 id = PoolId.unwrap(c.key.toId());
        _coins[token] = Coin({
            creator: t.creator,
            quote: t.quote,
            poolId: id,
            liquidity: c.liquidity,
            tickLower: c.tickLower,
            tickUpper: c.tickUpper
        });
        emit PoolCreated(token, id, t.quote, sqrtStart, c.tickLower, c.tickUpper, c.liquidity);
        poolManager.unlock(abi.encode(c));
    }

    /// @dev Add the locked position, then run the optional dev buy, settling each leg.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        Callback memory c = abi.decode(data, (Callback));
        Currency c0 = c.key.currency0;

        (BalanceDelta added,) = poolManager.modifyLiquidity(
            c.key,
            ModifyLiquidityParams({
                tickLower: c.tickLower,
                tickUpper: c.tickUpper,
                // forge-lint: disable-next-line(unsafe-typecast)
                liquidityDelta: int256(uint256(c.liquidity)),
                salt: bytes32(0)
            }),
            ""
        );
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 owed0 = uint256(uint128(-added.amount0()));
        poolManager.sync(c0);
        IERC20(Currency.unwrap(c0)).safeTransfer(address(poolManager), owed0);
        poolManager.settle();

        if (c.devBuyQuote > 0) {
            BalanceDelta d = poolManager.swap(
                c.key,
                SwapParams({
                    zeroForOne: false,
                    // forge-lint: disable-next-line(unsafe-typecast)
                    amountSpecified: -int256(c.devBuyQuote),
                    sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
                }),
                ""
            );
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 out = uint256(uint128(d.amount0()));
            if (out < c.minTokensOut) revert Slippage();
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 paid = uint256(uint128(-d.amount1()));
            poolManager.sync(c.key.currency1);
            IERC20(Currency.unwrap(c.key.currency1)).safeTransferFrom(c.payer, address(poolManager), paid);
            poolManager.settle();
            poolManager.take(c0, c.recipient, out);
        }
        return "";
    }

    function ticketDigest(LaunchTicket calldata t) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    TICKET_TYPEHASH,
                    t.creator,
                    keccak256(bytes(t.name)),
                    keccak256(bytes(t.symbol)),
                    t.metadataHash,
                    t.salt,
                    t.etchFeeWei,
                    t.deadline,
                    t.quote,
                    t.startTick,
                    t.creatorFeeBps,
                    t.buybackShareBps,
                    t.sitterDiscountBps,
                    t.antiSniper
                )
            )
        );
    }

    /// @notice Address a token will have for a given name, symbol and salt.
    function predictTokenAddress(string calldata name, string calldata symbol, bytes32 salt)
        external
        view
        returns (address)
    {
        bytes memory initCode = abi.encodePacked(type(RuneTokenV2).creationCode, abi.encode(name, symbol));
        return address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(this), salt, keccak256(initCode)))))
        );
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function isToken(address token) external view returns (bool) {
        return _coins[token].creator != address(0);
    }

    function coins(address token) external view returns (Coin memory) {
        return _coins[token];
    }

    function poolKey(address token) external view returns (PoolKey memory) {
        return _key(token, _coins[token].quote);
    }

    function _key(address token, address quote) internal view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(token),
            currency1: Currency.wrap(quote),
            fee: LP_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Admin: all of it applies to future launches only
    // ---------------------------------------------------------------------------------------------

    function setTicketSigner(address s) external onlyOwner {
        if (s == address(0)) revert ZeroAddress();
        ticketSigner = s;
        emit TicketSignerSet(s);
    }

    function setEtchTreasury(address t) external onlyOwner {
        if (t == address(0)) revert ZeroAddress();
        etchTreasury = t;
        emit EtchTreasurySet(t);
    }

    function setRouter(address r, bool allowed) external onlyOwner {
        if (r == address(0)) revert ZeroAddress();
        isRouter[r] = allowed;
        emit RouterSet(r, allowed);
    }

    /// @notice List or delist a quote token and set the range a coin's starting tick must be in when it is
    ///         priced in that token. A quote token must be a plain 18-decimals ERC-20.
    function setQuote(address token, bool allowed, int24 minStartTick, int24 maxStartTick) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (
            minStartTick < MIN_START_TICK || maxStartTick > MAX_START_TICK || minStartTick > maxStartTick
                || minStartTick % TICK_SPACING != 0 || maxStartTick % TICK_SPACING != 0
        ) revert BadParams();
        quotes[token] = Quote({allowed: allowed, minStartTick: minStartTick, maxStartTick: maxStartTick});
        emit QuoteSet(token, allowed, minStartTick, maxStartTick);
    }

    /// @notice Anti-sniper start rate and duration for future launches that turn it on.
    function setSniperParams(uint16 sniperFeeBps_, uint32 sniperDuration_) external onlyOwner {
        if (
            sniperFeeBps_ == 0 || sniperFeeBps_ > hook.MAX_SNIPER_FEE_BPS() || sniperDuration_ == 0
                || sniperDuration_ > hook.MAX_SNIPER_DURATION()
        ) revert BadParams();
        sniperFeeBps = sniperFeeBps_;
        sniperDuration = sniperDuration_;
        emit SniperParamsSet(sniperFeeBps_, sniperDuration_);
    }
}
