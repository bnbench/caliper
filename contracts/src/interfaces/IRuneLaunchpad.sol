// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

interface IRuneLaunchpad {
    /// @notice EIP-712 ticket signed by the backend's ticketSigner (SPEC.md 4.3).
    struct LaunchTicket {
        address creator;
        string name;
        string symbol;
        bytes32 metadataHash;
        bytes32 salt;
        uint256 etchFeeWei;
        uint256 deadline;
        /// @notice Creator's trading fee on every buy and sell, 0 to 200 bps (SPEC.md 7).
        uint16 creatorFeeBps;
        /// @notice Anti-sniper surcharge on buys right after launch, on or off.
        bool antiSniper;
        /// @notice Where the creator fee goes: false, to the creator; true, into buybacks of the coin that
        ///         are locked forever, for the holders (SPEC.md 4.4).
        bool buyback;
    }

    struct Coin {
        address creator;
        bytes32 poolId;
        uint128 liquidity;
        int24 tickLower;
        int24 tickUpper;
    }

    event TokenCreated(
        address indexed token,
        address indexed creator,
        bytes32 indexed salt,
        string name,
        string symbol,
        bytes32 metadataHash,
        uint256 etchFeeWei
    );
    /// @notice The coin's Uniswap v4 pool, opened with the whole supply locked as one position.
    event PoolCreated(
        address indexed token,
        bytes32 indexed poolId,
        uint160 sqrtPriceX96,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint16 creatorFeeBps,
        uint16 sniperFeeBps,
        uint32 sniperDuration
    );

    function btcb() external view returns (address);

    function isToken(address token) external view returns (bool);

    function coins(address token) external view returns (Coin memory);

    function poolKey(address token) external view returns (PoolKey memory);

    function createToken(LaunchTicket calldata t, bytes calldata sig, uint256 devBuyBtcb, uint256 minTokensOut)
        external
        payable
        returns (address token);
}
