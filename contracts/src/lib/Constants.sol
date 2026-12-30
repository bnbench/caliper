// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Token and Rune shape shared by every BNBench contract (SPEC.md 1.5, 3.3 D3).
library Constants {
    uint256 internal constant TOTAL_SUPPLY = 1_000_000_000e18;
    uint8 internal constant RUNE_DIVISIBILITY = 6;
    uint256 internal constant RUNE_PREMINE = 1e15;
    /// @dev Token wei per Rune unit: 10^(18 - 6).
    uint256 internal constant UNIT_SCALE = 1e12;
}
