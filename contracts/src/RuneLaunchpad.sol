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

import {RuneToken} from "./RuneToken.sol";
import {BNBenchHook} from "./BNBenchHook.sol";
import {LaunchMath} from "./lib/LaunchMath.sol";
import {Constants} from "./lib/Constants.sol";
import {IRuneLaunchpad} from "./interfaces/IRuneLaunchpad.sol";
import {IFeeVault} from "./interfaces/IFeeVault.sol";

/// @title RuneLaunchpad
/// @notice Creates BNBench coins straight onto Uniswap v4 (SPEC.md 4.3). No bonding curve: in one
///         transaction it deploys the token, opens its coin/BTCB pool on the BNBenchHook at the starting
///         price, and puts the whole supply in as a single one-sided position from that price up. This
///         contract owns the position and has no function that removes it, so the liquidity is locked
///         forever. The creator may buy first in the same transaction (dev buy).
/// @dev    The token must sort below BTCB (currency0) so the position is in range from the first block
///         and every router sees live liquidity; the backend picks a salt that gives such an address.
contract RuneLaunchpad is IRuneLaunchpad, IUnlockCallback, Ownable2Step, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    bytes32 public constant TICKET_TYPEHASH = keccak256(
        "LaunchTicket(address creator,string name,string symbol,bytes32 metadataHash,bytes32 salt,uint256 etchFeeWei,uint256 deadline,uint16 creatorFeeBps,bool antiSniper,bool buyback)"
    );
    /// @notice LP fee is zero: the hook charges the whole trading fee, in BTCB.
    uint24 public constant LP_FEE = 0;
    int24 public constant TICK_SPACING = 200;
    /// @notice Bounds for the owner-set starting price (BTCB per token, both 18 decimals): about
    ///         1e-13 to 1e-6 BTCB per token, i.e. a starting market cap of 0.0001 to 1,000 BTCB.
    int24 public constant MIN_START_TICK = -299_400;
    int24 public constant MAX_START_TICK = -138_200;

    address public immutable override btcb;
    IPoolManager public immutable poolManager;
    BNBenchHook public immutable hook;
    IFeeVault public immutable feeVault;

    address public ticketSigner;
    address public etchTreasury;
    /// @notice BNBenchRouter, allowed to call createToken on the creator's behalf (BNB launches).
    address public router;
    /// @notice Starting price of new pools, as a tick. -237,800 is about 4.7e-11 BTCB per token,
    ///         a starting market cap of about 0.047 BTCB.
    int24 public startTick = -237_800;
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
        uint256 devBuyBtcb;
        uint256 minTokensOut;
    }

    error InvalidTicket();
    error TicketExpired();
    error SaltUsed();
    error NotCreator();
    error WrongEtchFee();
    error EtchFeeTransferFailed();
    error FeeTooHigh();
    error TokenOrder();
    error Slippage();
    error OnlyPoolManager();
    error BadParams();
    error ZeroAddress();

    event TicketSignerSet(address signer);
    event EtchTreasurySet(address treasury);
    event RouterSet(address router);
    event LaunchParamsSet(int24 startTick, uint16 sniperFeeBps, uint32 sniperDuration);

    constructor(
        address owner_,
        address btcb_,
        address poolManager_,
        address hook_,
        address feeVault_,
        address ticketSigner_,
        address etchTreasury_
    ) Ownable(owner_) EIP712("BNBench Launchpad", "3") {
        if (btcb_ == address(0) || poolManager_ == address(0) || hook_ == address(0)) revert ZeroAddress();
        if (feeVault_ == address(0) || ticketSigner_ == address(0) || etchTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        btcb = btcb_;
        poolManager = IPoolManager(poolManager_);
        hook = BNBenchHook(hook_);
        feeVault = IFeeVault(feeVault_);
        ticketSigner = ticketSigner_;
        etchTreasury = etchTreasury_;
    }

    // ---------------------------------------------------------------------------------------------
    // Launch
    // ---------------------------------------------------------------------------------------------

    /// @notice Create a coin from a backend-signed ticket, pay the etch fee in BNB, open its pool and
    ///         optionally dev-buy with BTCB pulled from the caller. Dev-buy tokens go to `t.creator`.
    function createToken(LaunchTicket calldata t, bytes calldata sig, uint256 devBuyBtcb, uint256 minTokensOut)
        external
        payable
        nonReentrant
        returns (address token)
    {
        if (msg.sender != t.creator && msg.sender != router) revert NotCreator();
        if (block.timestamp > t.deadline) revert TicketExpired();
        if (usedSalt[t.salt]) revert SaltUsed();
        if (!SignatureChecker.isValidSignatureNow(ticketSigner, ticketDigest(t), sig)) revert InvalidTicket();
        if (msg.value != t.etchFeeWei) revert WrongEtchFee();
        if (t.creatorFeeBps > hook.MAX_CREATOR_FEE_BPS()) revert FeeTooHigh();
        usedSalt[t.salt] = true;

        token = address(new RuneToken{salt: t.salt}(t.name, t.symbol));
        if (uint160(token) >= uint160(btcb)) revert TokenOrder();
        feeVault.registerToken(token, t.creator);
        emit TokenCreated(token, t.creator, t.salt, t.name, t.symbol, t.metadataHash, t.etchFeeWei);

        _openPool(token, t, msg.sender, devBuyBtcb, minTokensOut);

        if (msg.value > 0) {
            (bool ok,) = etchTreasury.call{value: msg.value}("");
            if (!ok) revert EtchFeeTransferFailed();
        }
    }

    function _openPool(address token, LaunchTicket calldata t, address payer, uint256 devBuyBtcb, uint256 minOut)
        internal
    {
        Callback memory c;
        c.key = _key(token);
        c.tickLower = startTick;
        c.tickUpper = TickMath.maxUsableTick(TICK_SPACING);
        c.payer = payer;
        c.recipient = t.creator;
        c.devBuyBtcb = devBuyBtcb;
        c.minTokensOut = minOut;

        uint16 sFee = t.antiSniper ? sniperFeeBps : 0;
        uint32 sDur = t.antiSniper ? sniperDuration : 0;
        hook.registerPool(c.key, t.creatorFeeBps, sFee, sDur, t.buyback);

        uint160 sqrtStart = TickMath.getSqrtPriceAtTick(c.tickLower);
        poolManager.initialize(c.key, sqrtStart);
        c.liquidity = LaunchMath.liquidityForAmount0(
            sqrtStart, TickMath.getSqrtPriceAtTick(c.tickUpper), Constants.TOTAL_SUPPLY
        );

        bytes32 id = PoolId.unwrap(c.key.toId());
        _coins[token] = Coin({
            creator: t.creator, poolId: id, liquidity: c.liquidity, tickLower: c.tickLower, tickUpper: c.tickUpper
        });
        emit PoolCreated(token, id, sqrtStart, c.tickLower, c.tickUpper, c.liquidity, t.creatorFeeBps, sFee, sDur);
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

        if (c.devBuyBtcb > 0) {
            BalanceDelta d = poolManager.swap(
                c.key,
                SwapParams({
                    zeroForOne: false,
                    // forge-lint: disable-next-line(unsafe-typecast)
                    amountSpecified: -int256(c.devBuyBtcb),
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
            IERC20(btcb).safeTransferFrom(c.payer, address(poolManager), paid);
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
                    t.creatorFeeBps,
                    t.antiSniper,
                    t.buyback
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
        bytes memory initCode = abi.encodePacked(type(RuneToken).creationCode, abi.encode(name, symbol));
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
        return _key(token);
    }

    function _key(address token) internal view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(token),
            currency1: Currency.wrap(btcb),
            fee: LP_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Admin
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

    function setRouter(address r) external onlyOwner {
        router = r;
        emit RouterSet(r);
    }

    /// @notice Starting price and anti-sniper settings for future launches; existing pools keep theirs.
    function setLaunchParams(int24 startTick_, uint16 sniperFeeBps_, uint32 sniperDuration_) external onlyOwner {
        if (
            startTick_ < MIN_START_TICK || startTick_ > MAX_START_TICK || startTick_ % TICK_SPACING != 0
                || sniperFeeBps_ == 0 || sniperFeeBps_ > hook.MAX_SNIPER_FEE_BPS() || sniperDuration_ == 0
                || sniperDuration_ > hook.MAX_SNIPER_DURATION()
        ) revert BadParams();
        startTick = startTick_;
        sniperFeeBps = sniperFeeBps_;
        sniperDuration = sniperDuration_;
        emit LaunchParamsSet(startTick_, sniperFeeBps_, sniperDuration_);
    }
}
