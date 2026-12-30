// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Constants} from "./lib/Constants.sol";

/// @title RuneToken
/// @notice Fixed-supply ERC-20 mirrored 1:1 by a Bitcoin Rune (SPEC.md 4.1). No owner, no mint, no
///         blacklist, no transfer tax: a plain token that every DEX router and wallet handles. The whole
///         supply is minted to the launchpad, which locks it in the coin's Uniswap v4 pool in the same
///         transaction. Trading fees are charged by the pool's hook, not by this token.
contract RuneToken is ERC20, ERC20Permit {
    address public immutable launchpad;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) ERC20Permit(name_) {
        launchpad = msg.sender;
        _mint(msg.sender, Constants.TOTAL_SUPPLY);
    }
}
