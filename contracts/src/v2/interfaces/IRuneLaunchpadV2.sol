// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

interface IRuneLaunchpadV2 {
    /// @notice EIP-712 ticket signed by the backend's ticketSigner (SPEC.md 4.9).
    struct LaunchTicket {
        address creator;
        string name;
        string symbol;
        bytes32 metadataHash;
        bytes32 salt;
        uint256 etchFeeWei;
        uint256 deadline;
        /// @notice The token the coin is priced and traded in: BTCB or another listed quote token.
        address quote;
        /// @notice The pool's opening price as a tick: the coin's depth.
        int24 startTick;
        /// @notice Creator's trading fee on every buy and sell, 0 to 200 bps.
        uint16 creatorFeeBps;
        /// @notice Share of the creator fee that buys the coin back and locks it, 0 to 10,000 bps.
        uint16 buybackShareBps;
        /// @notice Largest share of the creator fee waived for a seller who has held 30 days, 0 to 10,000 bps.
        uint16 sitterDiscountBps;
        /// @notice Anti-sniper surcharge on buys right after launch, on or off.
        bool antiSniper;
    }

    struct Coin {
        address creator;
        address quote;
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
        address indexed quote,
        uint160 sqrtPriceX96,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity
    );

    function isToken(address token) external view returns (bool);

    function coins(address token) external view returns (Coin memory);

    function poolKey(address token) external view returns (PoolKey memory);

    function createToken(LaunchTicket calldata t, bytes calldata sig, uint256 devBuyQuote, uint256 minTokensOut)
        external
        payable
        returns (address token);
}
