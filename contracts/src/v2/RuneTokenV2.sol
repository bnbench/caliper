// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Constants} from "../lib/Constants.sol";

/// @title RuneTokenV2
/// @notice Fixed-supply ERC-20 mirrored 1:1 by a Bitcoin Rune, that also remembers how long each holder
///         has been sitting on it (SPEC.md 4.9). No owner, no mint, no blocklist, no transfer tax and no
///         calls to other contracts: transfers behave exactly like a plain token's. The whole supply is
///         minted to the launchpad, which locks it in the coin's Uniswap v4 pool in the same transaction.
/// @dev    Seat time is one number per holder, `seatedSince`: the amount-weighted time the holder's coins
///         arrived. Receiving coins moves it toward now in proportion to the amount received; sending
///         coins out leaves it alone. It can therefore only be earned by holding, and never sent on.
contract RuneTokenV2 is ERC20, ERC20Permit {
    address public immutable launchpad;

    /// @notice A seat counts up to this long. Coins that arrive are averaged in against at most this
    ///         much seat, so time held beyond it cannot be passed on to fresh coins.
    uint256 public constant SEAT_CAP = 30 days;

    /// @dev Seats are kept in microseconds, so that one tiny transfer moves a seat by a millionth of a
    ///      second at least, not by a whole second: wearing a holder's seat down with dust costs more
    ///      gas than any discount is worth.
    uint256 private constant UNIT = 1e6;

    /// @dev Amount-weighted arrival time of each holder's coins, Unix microseconds.
    mapping(address holder => uint64) private _since;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) ERC20Permit(name_) {
        launchpad = msg.sender;
        _mint(msg.sender, Constants.TOTAL_SUPPLY);
    }

    /// @notice The amount-weighted time `holder`'s coins arrived, as a Unix time in seconds (rounded up,
    ///         so a seat is never overstated). Zero for an empty wallet.
    function seatedSince(address holder) public view returns (uint48) {
        if (balanceOf(holder) == 0) return 0;
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint48((uint256(_since[holder]) + UNIT - 1) / UNIT);
    }

    /// @notice Seconds `holder` has been sitting on its coins, at most `SEAT_CAP`. Zero for an empty wallet.
    function seatTime(address holder) external view returns (uint256) {
        uint48 since = seatedSince(holder);
        if (since == 0 || since >= block.timestamp) return 0;
        uint256 seat = block.timestamp - since;
        return seat > SEAT_CAP ? SEAT_CAP : seat;
    }

    /// @dev On every receipt: a seat longer than SEAT_CAP is first cut to it, then
    ///      since += ceil((now - since) * value / (balance + value)). Rounding up never overstates a seat.
    function _update(address from, address to, uint256 value) internal override {
        if (to != address(0) && to != from && value != 0) {
            uint256 bal = balanceOf(to);
            uint256 nowU = block.timestamp * UNIT;
            uint256 since = nowU;
            if (bal != 0) {
                since = _since[to];
                uint256 cap = SEAT_CAP * UNIT;
                if (nowU > cap && since < nowU - cap) since = nowU - cap;
                since += Math.mulDiv(nowU - since, value, bal + value, Math.Rounding.Ceil);
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            _since[to] = uint64(since);
        }
        super._update(from, to, value);
    }
}
