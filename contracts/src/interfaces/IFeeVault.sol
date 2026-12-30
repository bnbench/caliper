// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IFeeVault {
    function registerToken(address token, address creator) external;
    function accrue(address token, uint256 creatorAmount, uint256 protocolAmount) external;
}
