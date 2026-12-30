// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title RuneBridge
/// @notice Lock vault between a BSC token and its Bitcoin Rune (SPEC.md 4.5). It never mints or burns.
///         Invariant: Runes outside Bitcoin custody == tokens this bridge holds for Sent withdrawals
///         minus tokens it has released for deposits.
///
///         - To Bitcoin: `bridgeToRune` locks tokens and records a Pending request; it ends exactly one
///           way, `Sent` (with the Bitcoin txid) or `Refunded` (tokens back to the requester).
///         - To BSC: after a Rune deposit to custody is final, the attester calls `release`. Each
///           Bitcoin outpoint can be released once per token.
///
///         Roles: owner (register, enable once, attester, fees, limits, pause), attester (markSent,
///         refund, release), guardian (pause only). Neither owner nor attester can move locked
///         tokens anywhere except back to requesters or to deposit recipients.
contract RuneBridge is Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Coin {
        bool registered;
        bool enabled;
        uint64 runeBlock;
        uint32 runeTx;
        uint256 unitScale;
        uint64 nextSeq;
    }

    enum Status {
        None,
        Pending,
        Sent,
        Refunded
    }

    struct Withdrawal {
        address user;
        uint256 amount;
        bytes32 taprootProgram;
        Status status;
        bytes32 btcTxid;
    }

    struct Limits {
        uint256 minWithdrawal; // token wei, 0 = one Rune unit
        uint256 dailyReleaseCap; // token wei per UTC day, 0 = unlimited
    }

    struct Stats {
        uint256 locked; // total ever requested
        uint256 sent; // total marked Sent
        uint256 refunded; // total refunded
        uint256 released; // total released for deposits
        uint256 pending; // currently Pending
    }

    uint256 public constant MAX_WITHDRAWAL_FEE = 0.1 ether;

    address public attester;
    address public guardian;
    address public feeReceiver;
    uint256 public withdrawalFee;

    mapping(address token => Coin) internal _coins;
    mapping(address token => Limits) public limits;
    mapping(address token => Stats) public stats;
    mapping(address token => mapping(uint64 seq => Withdrawal)) internal _withdrawals;
    mapping(bytes32 receiptKey => bool) public released;
    mapping(address token => mapping(uint256 day => uint256)) public releasedOnDay;

    error OnlyAttester();
    error OnlyGuardian();
    error ZeroAddress();
    error AlreadyRegistered();
    error NotRegistered();
    error AlreadyEnabled();
    error NotEnabled();
    error BadDecimals();
    error BadAmount();
    error BadProgram();
    error WrongFee();
    error FeeTooHigh();
    error FeeTransferFailed();
    error NotPending();
    error AlreadyReleased();
    error ExceedsBacking();
    error DailyCapExceeded();
    error BadRuneId();

    event CoinRegistered(address indexed token, uint256 unitScale);
    event RuneEnabled(address indexed token, uint64 runeBlock, uint32 runeTx);
    event WithdrawalRequested(
        address indexed token, uint64 indexed seq, address indexed user, uint256 amount, bytes32 taprootProgram
    );
    event WithdrawalSent(address indexed token, uint64 indexed seq, bytes32 btcTxid);
    event WithdrawalRefunded(address indexed token, uint64 indexed seq, address indexed user, uint256 amount);
    event DepositReleased(
        address indexed token, bytes32 indexed btcTxid, uint32 vout, uint256 amount, address indexed recipient
    );
    event AttesterSet(address attester);
    event GuardianSet(address guardian);
    event FeeSet(uint256 fee, address receiver);
    event LimitsSet(address indexed token, uint256 minWithdrawal, uint256 dailyReleaseCap);

    constructor(address owner_, address attester_, address guardian_, address feeReceiver_, uint256 withdrawalFee_)
        Ownable(owner_)
    {
        if (attester_ == address(0) || feeReceiver_ == address(0)) revert ZeroAddress();
        if (withdrawalFee_ > MAX_WITHDRAWAL_FEE) revert FeeTooHigh();
        attester = attester_;
        guardian = guardian_;
        feeReceiver = feeReceiver_;
        withdrawalFee = withdrawalFee_;
    }

    modifier onlyAttester() {
        if (msg.sender != attester) revert OnlyAttester();
        _;
    }

    // ---------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------

    function registerCoin(address token) external onlyOwner {
        Coin storage c = _coins[token];
        if (c.registered) revert AlreadyRegistered();
        uint8 dec = IERC20Metadata(token).decimals();
        if (dec < 6 || dec > 36) revert BadDecimals();
        c.registered = true;
        c.unitScale = 10 ** (dec - 6); // Rune divisibility is 6
        emit CoinRegistered(token, c.unitScale);
    }

    /// @notice Link the Rune ID (block:tx). Once per coin; it can never change.
    function enableRune(address token, uint64 runeBlock, uint32 runeTx) external onlyOwner {
        Coin storage c = _coins[token];
        if (!c.registered) revert NotRegistered();
        if (c.enabled) revert AlreadyEnabled();
        if (runeBlock == 0) revert BadRuneId();
        c.enabled = true;
        c.runeBlock = runeBlock;
        c.runeTx = runeTx;
        emit RuneEnabled(token, runeBlock, runeTx);
    }

    function setAttester(address a) external onlyOwner {
        if (a == address(0)) revert ZeroAddress();
        attester = a;
        emit AttesterSet(a);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    function setFee(uint256 fee, address receiver) external onlyOwner {
        if (fee > MAX_WITHDRAWAL_FEE) revert FeeTooHigh();
        if (receiver == address(0)) revert ZeroAddress();
        withdrawalFee = fee;
        feeReceiver = receiver;
        emit FeeSet(fee, receiver);
    }

    function setLimits(address token, uint256 minWithdrawal, uint256 dailyReleaseCap) external onlyOwner {
        if (!_coins[token].registered) revert NotRegistered();
        limits[token] = Limits(minWithdrawal, dailyReleaseCap);
        emit LimitsSet(token, minWithdrawal, dailyReleaseCap);
    }

    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert OnlyGuardian();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------------------------------------
    // Users
    // ---------------------------------------------------------------------------------------------

    /// @notice Lock `amount` tokens to receive `amount / unitScale` Rune units at the Taproot output
    ///         with x-only key `taprootProgram`. `msg.value` must equal `withdrawalFee`.
    function bridgeToRune(address token, uint256 amount, bytes32 taprootProgram)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (uint64 seq)
    {
        Coin storage c = _coins[token];
        if (!c.enabled) revert NotEnabled();
        if (amount == 0 || amount % c.unitScale != 0 || amount < limits[token].minWithdrawal) revert BadAmount();
        if (taprootProgram == bytes32(0)) revert BadProgram();
        if (msg.value != withdrawalFee) revert WrongFee();

        seq = c.nextSeq++;
        _withdrawals[token][seq] = Withdrawal(msg.sender, amount, taprootProgram, Status.Pending, bytes32(0));
        Stats storage s = stats[token];
        s.locked += amount;
        s.pending += amount;

        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        if (msg.value > 0) {
            (bool ok,) = feeReceiver.call{value: msg.value}("");
            if (!ok) revert FeeTransferFailed();
        }
        emit WithdrawalRequested(token, seq, msg.sender, amount, taprootProgram);
    }

    // ---------------------------------------------------------------------------------------------
    // Attester
    // ---------------------------------------------------------------------------------------------

    function markSent(address token, uint64 seq, bytes32 btcTxid) external onlyAttester {
        Withdrawal storage w = _withdrawals[token][seq];
        if (w.status != Status.Pending) revert NotPending();
        if (btcTxid == bytes32(0)) revert BadProgram();
        w.status = Status.Sent;
        w.btcTxid = btcTxid;
        Stats storage s = stats[token];
        s.pending -= w.amount;
        s.sent += w.amount;
        emit WithdrawalSent(token, seq, btcTxid);
    }

    function refund(address token, uint64 seq) external onlyAttester nonReentrant {
        Withdrawal storage w = _withdrawals[token][seq];
        if (w.status != Status.Pending) revert NotPending();
        w.status = Status.Refunded;
        Stats storage s = stats[token];
        s.pending -= w.amount;
        s.refunded += w.amount;
        IERC20(token).safeTransfer(w.user, w.amount);
        emit WithdrawalRefunded(token, seq, w.user, w.amount);
    }

    /// @notice Release tokens for a final Rune deposit to custody at Bitcoin outpoint (btcTxid, vout).
    /// @dev    Only tokens backing Sent withdrawals can be released; Pending requests stay refundable.
    function release(address token, bytes32 btcTxid, uint32 vout, uint256 amount, address recipient)
        external
        onlyAttester
        nonReentrant
        whenNotPaused
    {
        Coin storage c = _coins[token];
        if (!c.enabled) revert NotEnabled();
        if (amount == 0 || amount % c.unitScale != 0) revert BadAmount();
        if (recipient == address(0)) revert ZeroAddress();
        bytes32 key = receiptKey(token, btcTxid, vout);
        if (released[key]) revert AlreadyReleased();
        released[key] = true;

        Stats storage s = stats[token];
        if (s.released + amount > s.sent) revert ExceedsBacking();
        s.released += amount;

        uint256 cap = limits[token].dailyReleaseCap;
        if (cap != 0) {
            uint256 day = block.timestamp / 1 days;
            uint256 used = releasedOnDay[token][day] + amount;
            if (used > cap) revert DailyCapExceeded();
            releasedOnDay[token][day] = used;
        }

        IERC20(token).safeTransfer(recipient, amount);
        emit DepositReleased(token, btcTxid, vout, amount, recipient);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function coins(address token) external view returns (Coin memory) {
        return _coins[token];
    }

    function withdrawals(address token, uint64 seq) external view returns (Withdrawal memory) {
        return _withdrawals[token][seq];
    }

    function receiptKey(address token, bytes32 btcTxid, uint32 vout) public pure returns (bytes32) {
        return keccak256(abi.encode(token, btcTxid, vout));
    }

    /// @notice Rune units outside custody that this bridge is accountable for.
    function runesOutstanding(address token) external view returns (uint256 units) {
        Stats storage s = stats[token];
        uint256 scale = _coins[token].unitScale;
        return scale == 0 ? 0 : (s.sent - s.released) / scale;
    }
}
