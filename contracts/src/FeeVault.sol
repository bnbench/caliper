// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IFeeVault} from "./interfaces/IFeeVault.sol";

interface IFeeHook {
    function flush() external returns (uint256);
}

/// @title FeeVault
/// @notice Holds BTCB trading fees per coin for its creator and for the protocol (SPEC.md 4.6). The
///         BNBenchHook pays every Uniswap v4 trade's fee in here; the launchpad registers each coin.
///         Claims are pull-based. A creator may route its share to up to 10 recipients (bps sum to
///         10,000); the route can be set once and is then fixed.
contract FeeVault is IFeeVault, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_ROUTE = 10;
    uint256 public constant BPS = 10_000;

    struct Route {
        address recipient;
        uint16 bps;
    }

    IERC20 public immutable btcb;
    address public launchpad;
    address public hook;
    address public protocolReceiver;

    mapping(address token => address) public creatorOf;
    mapping(address token => uint256) public creatorAccrued;
    mapping(address token => uint256) public creatorClaimed;
    uint256 public protocolAccrued;
    uint256 public protocolClaimed;
    mapping(address token => Route[]) internal _routes;

    error OnlyLaunchpad();
    error OnlyHook();
    error OnlyCreator();
    error AlreadySet();
    error AlreadyRegistered();
    error UnknownToken();
    error BadRoute();
    error RouteAlreadySet();
    error ZeroAddress();
    error NothingToClaim();

    event LaunchpadSet(address launchpad);
    event HookSet(address hook);
    event ProtocolReceiverSet(address receiver);
    event TokenRegistered(address indexed token, address indexed creator);
    event Accrued(address indexed token, uint256 creatorAmount, uint256 protocolAmount);
    event CreatorChanged(address indexed token, address indexed oldCreator, address indexed newCreator);
    event RouteSet(address indexed token, address[] recipients, uint16[] bps);
    event CreatorClaimed(address indexed token, address indexed to, uint256 amount);
    event ProtocolClaimed(address indexed to, uint256 amount);

    constructor(address owner_, address btcb_, address protocolReceiver_) Ownable(owner_) {
        if (btcb_ == address(0) || protocolReceiver_ == address(0)) revert ZeroAddress();
        btcb = IERC20(btcb_);
        protocolReceiver = protocolReceiver_;
    }

    modifier onlyLaunchpad() {
        if (msg.sender != launchpad) revert OnlyLaunchpad();
        _;
    }

    /// @notice One-time wiring, done by the deploy script right after the launchpad exists.
    function setLaunchpad(address lp) external onlyOwner {
        if (launchpad != address(0)) revert AlreadySet();
        if (lp == address(0)) revert ZeroAddress();
        launchpad = lp;
        emit LaunchpadSet(lp);
    }

    /// @notice One-time wiring of the BNBenchHook, the only contract that may credit fees.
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

    function registerToken(address token, address creator) external onlyLaunchpad {
        if (creatorOf[token] != address(0)) revert AlreadyRegistered();
        if (creator == address(0)) revert ZeroAddress();
        creatorOf[token] = creator;
        emit TokenRegistered(token, creator);
    }

    /// @dev The hook sends `creatorAmount + protocolAmount` BTCB here before calling.
    function accrue(address token, uint256 creatorAmount, uint256 protocolAmount) external {
        if (msg.sender != hook) revert OnlyHook();
        if (creatorOf[token] == address(0)) revert UnknownToken();
        creatorAccrued[token] += creatorAmount;
        protocolAccrued += protocolAmount;
        emit Accrued(token, creatorAmount, protocolAmount);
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

    /// @notice Pay out the creator share. Anyone may call; funds only go to the creator or its route.
    function claimCreator(address token) external nonReentrant returns (uint256 amount) {
        address creator = creatorOf[token];
        if (creator == address(0)) revert UnknownToken();
        amount = creatorClaimable(token);
        if (amount == 0) revert NothingToClaim();
        creatorClaimed[token] += amount;
        _ensureBalance(amount);

        Route[] storage route = _routes[token];
        uint256 n = route.length;
        if (n == 0) {
            btcb.safeTransfer(creator, amount);
            emit CreatorClaimed(token, creator, amount);
            return amount;
        }
        uint256 paid;
        for (uint256 i; i < n; ++i) {
            uint256 part = i == n - 1 ? amount - paid : amount * route[i].bps / BPS;
            paid += part;
            if (part > 0) {
                btcb.safeTransfer(route[i].recipient, part);
                emit CreatorClaimed(token, route[i].recipient, part);
            }
        }
    }

    function claimProtocol() external nonReentrant returns (uint256 amount) {
        amount = protocolAccrued - protocolClaimed;
        if (amount == 0) revert NothingToClaim();
        protocolClaimed += amount;
        _ensureBalance(amount);
        btcb.safeTransfer(protocolReceiver, amount);
        emit ProtocolClaimed(protocolReceiver, amount);
    }

    /// @dev Fees sit in the PoolManager as the hook's claims until flushed here.
    function _ensureBalance(uint256 amount) internal {
        if (btcb.balanceOf(address(this)) < amount && hook != address(0)) IFeeHook(hook).flush();
    }
}
