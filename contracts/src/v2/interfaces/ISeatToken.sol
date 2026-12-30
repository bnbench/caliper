// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice The seat-time views of RuneTokenV2 (SPEC.md 4.9).
interface ISeatToken {
    function seatedSince(address holder) external view returns (uint48);
    function seatTime(address holder) external view returns (uint256);
}
