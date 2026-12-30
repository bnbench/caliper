// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BaseV2} from "../v2/BaseV2.sol";
import {DataSwapper} from "../v2/MocksV2.sol";
import {IRuneLaunchpad} from "../../src/interfaces/IRuneLaunchpad.sol";
import {IRuneLaunchpadV2} from "../../src/v2/interfaces/IRuneLaunchpadV2.sol";

/// @notice Shared by the Caliper differential tests. Everything here
///         drives the REAL hooks, fee vaults and Uniswap v4 PoolManager of both contract sets, and reads
///         what they did from their own logs:
///         - the fee, from the PoolManager's ERC-6909 mint to the hook (and the hook's Trade event);
///         - the credits, from the fee vault's Accrued event;
///         - the fee base and the buyback, from the PoolManager's Swap events.
abstract contract CaliperBase is BaseV2 {
    bytes32 internal constant T_SWAP = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
    bytes32 internal constant T_CLAIM = keccak256("Transfer(address,address,address,uint256,uint256)");
    bytes32 internal constant T_ACCRUED_1 = keccak256("Accrued(address,uint256,uint256)");
    bytes32 internal constant T_ACCRUED_2 = keccak256("Accrued(address,uint256,uint256,address,uint256)");
    bytes32 internal constant T_TRADE =
        keccak256("Trade(address,address,bool,uint256,uint256,uint256,uint256,uint160)");

    /// Every pool in these tests opens at this time, so `elapsed` is `block.timestamp - T0`.
    uint256 internal constant T0 = 1_800_000_000;
    string internal constant OUT_DIR = "test/caliper/out/";

    /// A third-party-style swapper: not the launchpad, not a router the hook trusts.
    DataSwapper internal sw;

    /// What one swap did, read from logs only.
    struct Obs {
        // PoolManager Swap of the trade itself (the first Swap on the pool): the pool's own deltas
        bool traded;
        address swapSender;
        uint256 poolToken; // |amount0|
        uint256 poolQuote; // |amount1|
        // PoolManager ERC-6909 mint of the quote token to the hook: the fee
        uint256 feeMinted;
        uint256 mints;
        // the hook's own buyback swap (a second Swap on the pool, sender = hook)
        uint256 buybackSwaps;
        uint256 buybackSpent;
        uint256 buybackGot;
        // fee vault Accrued
        uint256 accruals;
        uint256 creator;
        uint256 protocolNet;
        address referrer;
        uint256 referral;
        // hook Trade
        uint256 trades;
        bool tradeIsBuy;
        uint256 tradeToken;
        uint256 tradeQuote;
        uint256 tradeFee;
        uint256 tradeCreatorFee;
    }

    function setUp() public virtual override {
        super.setUp();
        vm.warp(T0);
        sw = new DataSwapper(pm);
    }

    // ---------------------------------------------------------------------------------------------
    // Launching with a given configuration
    // ---------------------------------------------------------------------------------------------

    function _salt1(bytes32 seed) internal view returns (bytes32 salt) {
        for (uint256 i;; ++i) {
            salt = keccak256(abi.encode(seed, i));
            if (uint160(lp.predictTokenAddress("Gold Rune", "GOLD", salt)) < uint160(address(btcb))) return salt;
        }
    }

    /// A coin on contract set 1. `sniperFee == 0` launches with anti-sniper off.
    function _launch1(bytes32 seed, uint16 creator, bool isBuyback, uint16 sniperFee, uint32 sniperDur, uint256 devBuy)
        internal
        returns (address token)
    {
        creatorFeeBps = creator;
        buyback = isBuyback;
        antiSniper = sniperFee != 0;
        if (antiSniper) {
            int24 tick = lp.startTick();
            vm.prank(owner);
            lp.setLaunchParams(tick, sniperFee, sniperDur);
        }
        if (devBuy != 0) btcb.mint(alice, devBuy);
        IRuneLaunchpad.LaunchTicket memory t = ticket(alice, _salt1(seed));
        bytes memory sig = sign(t, signerPk);
        vm.prank(alice);
        token = lp.createToken{value: ETCH_FEE}(t, sig, devBuy, 0);
    }

    /// A coin on contract set 2, priced in BTCB.
    function _launch2(
        bytes32 seed,
        uint16 creator,
        uint16 dial,
        uint16 discount,
        uint16 sniperFee,
        uint32 sniperDur,
        uint256 devBuy
    ) internal returns (address token) {
        creatorFeeBps = creator;
        buybackShareBps = dial;
        sitterDiscountBps = discount;
        antiSniper = sniperFee != 0;
        if (antiSniper) {
            vm.prank(owner);
            lp2.setSniperParams(sniperFee, sniperDur);
        }
        if (devBuy != 0) btcb.mint(alice, devBuy);
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, goodSalt(seed));
        bytes memory sig = sign2(t, signerPk);
        vm.prank(alice);
        token = lp2.createToken{value: ETCH_FEE}(t, sig, devBuy, 0);
    }

    function _key(bool v2, address token) internal view returns (PoolKey memory) {
        return v2 ? lp2.poolKey(token) : lp.poolKey(token);
    }

    function _id(bool v2, address token) internal view returns (PoolId) {
        return PoolId.wrap(v2 ? lp2.coins(token).poolId : lp.coins(token).poolId);
    }

    function _hook(bool v2) internal view returns (address) {
        return v2 ? address(hook2) : address(hook);
    }

    function _vault(bool v2) internal view returns (address) {
        return v2 ? address(vault2) : address(vault);
    }

    function _rates(bool v2, address token, bool isBuy) internal view returns (uint256 total, uint256 sniper) {
        return v2 ? hook2.currentFeeBps(_id(true, token), isBuy) : hook.currentFeeBps(_id(false, token), isBuy);
    }

    /// The hook's fee claims in BTCB inside the PoolManager.
    function _claims(bool v2) internal view returns (uint256) {
        return pm.balanceOf(_hook(v2), uint256(uint160(address(btcb))));
    }

    /// Give `who` BTCB and let the test swapper and both routers pull BTCB and `token` from it.
    function _fund(address who, address token, uint256 btcbAmount) internal {
        if (btcbAmount != 0) btcb.mint(who, btcbAmount);
        vm.startPrank(who);
        btcb.approve(address(sw), type(uint256).max);
        btcb.approve(address(router), type(uint256).max);
        btcb.approve(address(router2), type(uint256).max);
        IERC20(token).approve(address(sw), type(uint256).max);
        IERC20(token).approve(address(router), type(uint256).max);
        IERC20(token).approve(address(router2), type(uint256).max);
        vm.stopPrank();
    }

    /// One swap through the test swapper, as `who`. `zeroForOne` = sell; negative amount = exact input.
    function _swap(address who, PoolKey memory key, bool zeroForOne, int256 amountSpecified, bytes memory hookData)
        internal
        returns (BalanceDelta d)
    {
        vm.prank(who);
        d = sw.swap(key, zeroForOne, amountSpecified, hookData);
    }

    // ---------------------------------------------------------------------------------------------
    // Reading what happened
    // ---------------------------------------------------------------------------------------------

    function _abs(int256 x) internal pure returns (uint256) {
        return x < 0 ? uint256(-x) : uint256(x);
    }

    /// Read one swap's logs. `poolId` is the coin's pool; `quote` its quote token.
    function _observe(Vm.Log[] memory logs, bool v2, address token, address quote) internal view returns (Obs memory o) {
        bytes32 poolId = PoolId.unwrap(_id(v2, token));
        address hookAt = _hook(v2);
        address vaultAt = _vault(v2);
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            bytes32 t0 = l.topics[0];
            if (l.emitter == address(pm) && t0 == T_SWAP && l.topics[1] == poolId) {
                (int128 a0, int128 a1,,,,) = abi.decode(l.data, (int128, int128, uint160, uint128, int24, uint24));
                address sender = address(uint160(uint256(l.topics[2])));
                if (sender == hookAt) {
                    o.buybackSwaps++;
                    o.buybackSpent += _abs(a1);
                    o.buybackGot += _abs(a0);
                } else {
                    require(!o.traded, "more than one trade on the pool");
                    o.traded = true;
                    o.swapSender = sender;
                    o.poolToken = _abs(a0);
                    o.poolQuote = _abs(a1);
                }
            } else if (l.emitter == address(pm) && t0 == T_CLAIM) {
                address from = address(uint160(uint256(l.topics[1])));
                address to = address(uint160(uint256(l.topics[2])));
                if (from == address(0) && to == hookAt && uint256(l.topics[3]) == uint256(uint160(quote))) {
                    (, uint256 amount) = abi.decode(l.data, (address, uint256));
                    o.feeMinted += amount;
                    o.mints++;
                }
            } else if (l.emitter == vaultAt && t0 == T_ACCRUED_1 && !v2) {
                if (address(uint160(uint256(l.topics[1]))) != token) continue;
                (uint256 c, uint256 p) = abi.decode(l.data, (uint256, uint256));
                o.accruals++;
                o.creator += c;
                o.protocolNet += p;
            } else if (l.emitter == vaultAt && t0 == T_ACCRUED_2 && v2) {
                if (address(uint160(uint256(l.topics[1]))) != token) continue;
                (uint256 c, uint256 p, uint256 r) = abi.decode(l.data, (uint256, uint256, uint256));
                o.accruals++;
                o.creator += c;
                o.protocolNet += p;
                o.referrer = address(uint160(uint256(l.topics[2])));
                o.referral += r;
            } else if (l.emitter == hookAt && t0 == T_TRADE) {
                if (address(uint160(uint256(l.topics[1]))) != token) continue;
                (bool isBuy, uint256 tokenAmount, uint256 quoteAmount, uint256 fee, uint256 creatorFee,) =
                    abi.decode(l.data, (bool, uint256, uint256, uint256, uint256, uint160));
                o.trades++;
                o.tradeIsBuy = isBuy;
                o.tradeToken = tokenAmount;
                o.tradeQuote = quoteAmount;
                o.tradeFee = fee;
                o.tradeCreatorFee = creatorFee;
            }
        }
    }

    /// The buyback budget of a swap: what the fee left after every credit in the vault. The hook either
    /// spent it in its own swap or kept the unspent rest as a claim.
    function _budget(Obs memory o) internal pure returns (uint256) {
        return o.feeMinted - o.creator - o.protocolNet - o.referral;
    }

    // ---------------------------------------------------------------------------------------------
    // Writing cases for `lake exe check` (schema caliper-vectors/1)
    // ---------------------------------------------------------------------------------------------

    struct CaseIn {
        string id;
        uint256 set;
        string path;
        uint256 amount;
        uint256 creatorFeeBps;
        uint256 buybackShareBps;
        uint256 sniperFeeBps;
        uint256 sniperDuration;
        uint256 elapsed;
        bool exempt;
        uint256 waiverBps;
        bool hasReferrer;
        uint256 referralShareBps;
    }

    function _q(uint256 x) internal pure returns (string memory) {
        return string.concat('"', vm.toString(x), '"');
    }

    function _b(bool x) internal pure returns (string memory) {
        return x ? "true" : "false";
    }

    function _caseJson(CaseIn memory c, uint256 totalBps, uint256 sniperBps, Obs memory o)
        internal
        pure
        returns (string memory)
    {
        string memory head = string.concat(
            '{"id":"', c.id, '","set":', vm.toString(c.set), ',"path":"', c.path, '","amount":', _q(c.amount)
        );
        string memory cfg = string.concat(
            ',"creatorFeeBps":',
            vm.toString(c.creatorFeeBps),
            ',"buybackShareBps":',
            vm.toString(c.buybackShareBps),
            ',"sniperFeeBps":',
            vm.toString(c.sniperFeeBps),
            ',"sniperDuration":',
            vm.toString(c.sniperDuration),
            ',"elapsed":',
            vm.toString(c.elapsed)
        );
        string memory rest = string.concat(
            ',"exempt":',
            _b(c.exempt),
            ',"waiverBps":',
            vm.toString(c.waiverBps),
            ',"hasReferrer":',
            _b(c.hasReferrer),
            ',"referralShareBps":',
            vm.toString(c.referralShareBps)
        );
        string memory exp1 = string.concat(
            ',"expect":{"totalBps":',
            vm.toString(totalBps),
            ',"sniperBps":',
            vm.toString(sniperBps),
            ',"fee":',
            _q(o.feeMinted),
            ',"protocol":',
            _q(o.protocolNet + o.referral)
        );
        string memory exp2 = string.concat(
            ',"creator":',
            _q(o.creator),
            ',"buyback":',
            _q(_budget(o)),
            ',"protocolNet":',
            _q(o.protocolNet),
            ',"referral":',
            _q(o.referral),
            "}}"
        );
        return string.concat(head, cfg, rest, exp1, exp2);
    }

    function _openFile(string memory name, string memory schema) internal returns (string memory path) {
        // the folder is git-ignored (`out/`), so a fresh checkout does not have it
        vm.createDir(OUT_DIR, true);
        path = string.concat(OUT_DIR, name);
        vm.writeFile(path, string.concat('{"schema":"', schema, '","cases":[\n'));
    }

    function _closeFile(string memory path) internal {
        vm.writeLine(path, "]}");
    }
}
