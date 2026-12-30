// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Liquidity for a position that holds only currency0 (SPEC.md 4.3).
library LaunchMath {
    uint256 internal constant Q96 = 2 ** 96;

    /// @dev L = amount0 * sqrtA * sqrtB / (sqrtB - sqrtA), prices in Q64.96, rounded down so the pool
    ///      never asks for more than `amount0`.
    function liquidityForAmount0(uint160 sqrtA, uint160 sqrtB, uint256 amount0) internal pure returns (uint128) {
        uint256 intermediate = Math.mulDiv(sqrtA, sqrtB, Q96);
        uint256 l = Math.mulDiv(amount0, intermediate, uint256(sqrtB) - sqrtA);
        require(l <= type(uint128).max, "liquidity overflow");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint128(l);
    }
}
