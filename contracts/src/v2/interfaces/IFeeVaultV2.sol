// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IFeeVaultV2 {
    function registerToken(address token, address creator, address quote) external;

    /// @dev The hook holds `creatorAmount + protocolAmount + referralAmount` of the coin's quote token as a
    ///      PoolManager claim when it calls this.
    function accrue(
        address token,
        uint256 creatorAmount,
        uint256 protocolAmount,
        address referrer,
        uint256 referralAmount
    ) external;
}
