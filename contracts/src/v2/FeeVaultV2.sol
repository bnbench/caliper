// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IFeeVaultV2} from "./interfaces/IFeeVaultV2.sol";

interface IFeeHookV2 {
    function flush(address quote) external returns (uint256);
}

/// @title FeeVaultV2
/// @notice Holds the trading fees of the second contract set (SPEC.md 4.9): per coin for its creator, and
///         per quote token for the protocol and for referrers. A coin's fees are in that coin's quote
///         token (BTCB, or the token it is paired with). Only the BNBenchHookV2 can register a coin or
///         credit a fee. Claims are pull-based and anyone may trigger one: the money only ever goes to
///         the creator (or the creator's route), the protocol receiver, or the referrer.
/// @dev    Quote tokens must be plain ERC-20s: no transfer tax, no rebasing.
contract FeeVaultV2 is IFeeVaultV2, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_ROUTE = 10;
    uint256 public constant BPS = 10_000;

    struct Route {
        address recipient;
        uint16 bps;
    }

    address public hook;
    address public protocolReceiver;

    mapping(address token => address) public creatorOf;
    mapping(address token => address) public quoteOf;
    mapping(address token => uint256) public creatorAccrued;
    mapping(address token => uint256) public creatorClaimed;
    mapping(address quote => uint256) public protocolAccrued;
    mapping(address quote => uint256) public protocolClaimed;
    mapping(address referrer => mapping(address quote => uint256)) public referralAccrued;
    mapping(address referrer => mapping(address quote => uint256)) public referralClaimed;
    mapping(address token => Route[]) internal _routes;

    error OnlyHook();
    error OnlyCreator();
    error AlreadySet();
    error AlreadyRegistered();
    error UnknownToken();
    error BadRoute();
    error RouteAlreadySet();
    error ZeroAddress();
    error NothingToClaim();

    event HookSet(address hook);
    event ProtocolReceiverSet(address receiver);
    event TokenRegistered(address indexed token, address indexed creator, address indexed quote);
    event Accrued(
        address indexed token,
        uint256 creatorAmount,
        uint256 protocolAmount,
        address indexed referrer,
        uint256 referralAmount
    );
    event CreatorChanged(address indexed token, address indexed oldCreator, address indexed newCreator);
    event RouteSet(address indexed token, address[] recipients, uint16[] bps);
    event CreatorClaimed(address indexed token, address indexed to, uint256 amount);
    event ProtocolClaimed(address indexed quote, address indexed to, uint256 amount);
    event ReferralClaimed(address indexed referrer, address indexed quote, uint256 amount);

    constructor(address owner_, address protocolReceiver_) Ownable(owner_) {
        if (protocolReceiver_ == address(0)) revert ZeroAddress();
        protocolReceiver = protocolReceiver_;
    }

    modifier onlyHook() {
        if (msg.sender != hook) revert OnlyHook();
        _;
    }

    /// @notice One-time wiring of the BNBenchHookV2, the only contract that may register coins and credit fees.
    function setHook(address h) external onlyOwner {
        if (hook != address(0)) revert AlreadySet();
        if (h == address(0)) revert ZeroAddress();
        hook = h;
        emit HookSet(h);
    }

    function setProtocolReceiver(address r) external onlyOwner {
        if (r == address(0)) revert ZeroAddress();
        protocolReceiver = r;
        emit ProtocolReceiverSet(r);
    }

    function registerToken(address token, address creator, address quote) external onlyHook {
        if (creatorOf[token] != address(0)) revert AlreadyRegistered();
        if (creator == address(0) || quote == address(0)) revert ZeroAddress();
        creatorOf[token] = creator;
        quoteOf[token] = quote;
        emit TokenRegistered(token, creator, quote);
    }

    function accrue(
        address token,
        uint256 creatorAmount,
        uint256 protocolAmount,
        address referrer,
        uint256 referralAmount
    ) external onlyHook {
        address quote = quoteOf[token];
        if (quote == address(0)) revert UnknownToken();
        creatorAccrued[token] += creatorAmount;
        protocolAccrued[quote] += protocolAmount;
        if (referralAmount != 0) referralAccrued[referrer][quote] += referralAmount;
        emit Accrued(token, creatorAmount, protocolAmount, referrer, referralAmount);
    }

    function setCreator(address token, address newCreator) external {
        address old = creatorOf[token];
        if (msg.sender != old) revert OnlyCreator();
        if (newCreator == address(0)) revert ZeroAddress();
        creatorOf[token] = newCreator;
        emit CreatorChanged(token, old, newCreator);
    }

    /// @notice Route the creator share to up to 10 recipients. Can be set once.
    function setRoute(address token, address[] calldata recipients, uint16[] calldata bps) external {
        if (msg.sender != creatorOf[token]) revert OnlyCreator();
        if (_routes[token].length != 0) revert RouteAlreadySet();
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_ROUTE || n != bps.length) revert BadRoute();
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            if (recipients[i] == address(0) || bps[i] == 0) revert BadRoute();
            sum += bps[i];
            _routes[token].push(Route(recipients[i], bps[i]));
        }
        if (sum != BPS) revert BadRoute();
        emit RouteSet(token, recipients, bps);
    }

    function routeOf(address token) external view returns (Route[] memory) {
        return _routes[token];
    }

    function creatorClaimable(address token) public view returns (uint256) {
        return creatorAccrued[token] - creatorClaimed[token];
    }

    function protocolClaimable(address quote) public view returns (uint256) {
        return protocolAccrued[quote] - protocolClaimed[quote];
    }

    function referralClaimable(address referrer, address quote) public view returns (uint256) {
        return referralAccrued[referrer][quote] - referralClaimed[referrer][quote];
    }

    /// @notice Pay out a coin's creator share, in the coin's quote token. Anyone may call; funds only go
    ///         to the creator or its route.
    function claimCreator(address token) external nonReentrant returns (uint256 amount) {
        address creator = creatorOf[token];
        if (creator == address(0)) revert UnknownToken();
        amount = creatorClaimable(token);
        if (amount == 0) revert NothingToClaim();
        creatorClaimed[token] += amount;
        IERC20 quote = IERC20(quoteOf[token]);
        _ensureBalance(quote, amount);

        Route[] storage route = _routes[token];
        uint256 n = route.length;
        if (n == 0) {
            quote.safeTransfer(creator, amount);
            emit CreatorClaimed(token, creator, amount);
            return amount;
        }
        uint256 paid;
        for (uint256 i; i < n; ++i) {
            uint256 part = i == n - 1 ? amount - paid : amount * route[i].bps / BPS;
            paid += part;
            if (part > 0) {
                quote.safeTransfer(route[i].recipient, part);
                emit CreatorClaimed(token, route[i].recipient, part);
            }
        }
    }

    /// @notice Pay the protocol's share held in `quote` to the protocol receiver. Anyone may call.
    function claimProtocol(address quote) external nonReentrant returns (uint256 amount) {
        amount = protocolClaimable(quote);
        if (amount == 0) revert NothingToClaim();
        protocolClaimed[quote] += amount;
        _ensureBalance(IERC20(quote), amount);
        IERC20(quote).safeTransfer(protocolReceiver, amount);
        emit ProtocolClaimed(quote, protocolReceiver, amount);
    }

    /// @notice Pay `referrer` what it has earned in `quote`. Anyone may call; funds only go to the referrer.
    function claimReferral(address referrer, address quote) external nonReentrant returns (uint256 amount) {
        amount = referralClaimable(referrer, quote);
        if (amount == 0) revert NothingToClaim();
        referralClaimed[referrer][quote] += amount;
        _ensureBalance(IERC20(quote), amount);
        IERC20(quote).safeTransfer(referrer, amount);
        emit ReferralClaimed(referrer, quote, amount);
    }

    /// @dev Fees sit in the PoolManager as the hook's claims until flushed here.
    function _ensureBalance(IERC20 quote, uint256 amount) internal {
        if (quote.balanceOf(address(this)) < amount) IFeeHookV2(hook).flush(address(quote));
    }
}
