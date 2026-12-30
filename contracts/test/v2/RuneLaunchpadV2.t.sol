// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseV2} from "./BaseV2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {RuneLaunchpadV2} from "../../src/v2/RuneLaunchpadV2.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";
import {BNBenchHookV2} from "../../src/v2/BNBenchHookV2.sol";
import {IRuneLaunchpadV2} from "../../src/v2/interfaces/IRuneLaunchpadV2.sol";

contract RuneLaunchpadV2Test is BaseV2 {
    using StateLibrary for IPoolManager;

    function _create(IRuneLaunchpadV2.LaunchTicket memory t, address caller, uint256 devBuy) internal returns (address) {
        bytes memory sig = sign2(t, signerPk);
        vm.prank(caller);
        return lp2.createToken{value: t.etchFeeWei}(t, sig, devBuy, 0);
    }

    function test_launch_locksWholeSupply_atChosenDepth() public {
        uint256 t0 = treasury.balance;
        address token = launch2(alice, keccak256("a"), 0);
        IRuneLaunchpadV2.Coin memory c = lp2.coins(token);
        assertTrue(lp2.isToken(token));
        assertEq(c.creator, alice);
        assertEq(c.quote, address(btcb));
        assertEq(c.tickLower, TICK_8X);
        assertEq(treasury.balance - t0, ETCH_FEE);
        // the whole supply sits in the PoolManager, none with the launchpad or the creator
        assertApproxEqAbs(IERC20(token).balanceOf(address(pm)), 1_000_000_000e18, 1e6);
        assertLt(IERC20(token).balanceOf(address(lp2)), 1e6);
        assertEq(IERC20(token).balanceOf(alice), 0);
        (uint160 sqrtPriceX96, int24 tick,,) = pm.getSlot0(PoolId.wrap(c.poolId));
        assertEq(tick, TICK_8X);
        assertEq(sqrtPriceX96, TickMath.getSqrtPriceAtTick(TICK_8X));
        assertEq(pm.getLiquidity(PoolId.wrap(c.poolId)), c.liquidity);
        assertEq(vault2.creatorOf(token), alice);
        assertEq(vault2.quoteOf(token), address(btcb));
        assertEq(RuneTokenV2(token).launchpad(), address(lp2));
        BNBenchHookV2.PoolConfig memory cfg = hook2.poolConfig(PoolId.wrap(c.poolId));
        assertEq(cfg.launchpad, address(lp2));
        assertEq(cfg.startSqrtPriceX96, sqrtPriceX96);
        assertEq(cfg.creatorFeeBps, 100);
    }

    /// Depth: the same buy moves an 8x coin's price far less than a 1x coin's, and buys far less of it.
    function test_depthTiers() public {
        uint256[3] memory share;
        int24[3] memory ticks = [TICK_1X, TICK_4X, TICK_8X];
        for (uint256 i; i < 3; ++i) {
            startTick = ticks[i];
            address token = launch2(alice, keccak256(abi.encode("depth", i)), 0);
            // starting market cap in BTCB: price x supply
            uint256 sqrtP = TickMath.getSqrtPriceAtTick(ticks[i]);
            uint256 cap = (sqrtP * sqrtP >> 96) * 1_000_000_000e18 >> 96;
            if (i == 0) assertApproxEqRel(cap, 0.0471e18, 0.01e18);
            if (i == 1) assertApproxEqRel(cap, 0.1872e18, 0.01e18);
            if (i == 2) assertApproxEqRel(cap, 0.3770e18, 0.01e18);
            vm.prank(bob);
            share[i] = router2.buy(token, 0.01e18, 0, bob, address(0));
        }
        // 0.01 BTCB buys about 17% of a 1x coin, 5% of a 4x coin, 2.6% of an 8x coin
        assertApproxEqRel(share[0], 173_000_000e18, 0.02e18);
        assertApproxEqRel(share[1], 50_100_000e18, 0.02e18);
        assertApproxEqRel(share[2], 25_500_000e18, 0.02e18);
    }

    function test_devBuy_goesToCreator_noSurcharge() public {
        antiSniper = true;
        address token = launch2(alice, keccak256("dev"), 0.05e18);
        assertGt(IERC20(token).balanceOf(alice), 0);
        assertEq(vault2.creatorClaimable(token), 0.0005e18);
        assertEq(btcb.balanceOf(alice), 100e18 - 0.05e18);
        // the creator's own seat starts at launch
        assertEq(RuneTokenV2(token).seatedSince(alice), block.timestamp);
    }

    function test_ticketChecks() public {
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, goodSalt("t"));
        bytes memory sig = sign2(t, signerPk);

        vm.prank(bob);
        vm.expectRevert(RuneLaunchpadV2.NotCreator.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);

        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.WrongEtchFee.selector);
        lp2.createToken{value: ETCH_FEE - 1}(t, sig, 0, 0);

        bytes memory bad = sign2(t, 0xBAD);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.InvalidTicket.selector);
        lp2.createToken{value: ETCH_FEE}(t, bad, 0, 0);

        // any field changed after signing breaks the signature: depth, quote, dial, discount
        IRuneLaunchpadV2.LaunchTicket memory m = ticket2(alice, t.salt);
        m.startTick = TICK_1X;
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.InvalidTicket.selector);
        lp2.createToken{value: ETCH_FEE}(m, sig, 0, 0);
        m = ticket2(alice, t.salt);
        m.buybackShareBps = 1;
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.InvalidTicket.selector);
        lp2.createToken{value: ETCH_FEE}(m, sig, 0, 0);
        m = ticket2(alice, t.salt);
        m.sitterDiscountBps = 1;
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.InvalidTicket.selector);
        lp2.createToken{value: ETCH_FEE}(m, sig, 0, 0);

        vm.warp(block.timestamp + 11 minutes);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.TicketExpired.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
        vm.warp(block.timestamp - 11 minutes);

        vm.prank(alice);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.SaltUsed.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
    }

    function test_startTick_mustBeInTheQuoteBounds() public {
        int24[4] memory bad = [int24(-299_600), int24(-138_000), int24(-217_100), int24(0)];
        for (uint256 i; i < bad.length; ++i) {
            startTick = bad[i];
            IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, goodSalt(bytes32(i)));
            bytes memory sig = sign2(t, signerPk);
            vm.prank(alice);
            vm.expectRevert(RuneLaunchpadV2.BadStartTick.selector);
            lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
        }
        startTick = -299_400;
        launch2(alice, keccak256("lo"), 0);
        startTick = -138_200;
        launch2(alice, keccak256("hi"), 0);
    }

    function test_quote_mustBeListed_andCoinMustSortBelowIt() public {
        quoteToken = address(wbnb);
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, keccak256("q"));
        bytes memory sig = sign2(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.QuoteNotAllowed.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);

        // a salt whose address sorts above the quote token is refused
        quoteToken = address(btcb);
        bytes32 salt;
        vm.etch(address(0x10), hex"00");
        // list a quote token at a very low address so that every coin sorts above it
        vm.prank(owner);
        lp2.setQuote(address(0x10), true, -299_400, -138_200);
        quoteToken = address(0x10);
        t = ticket2(alice, salt);
        sig = sign2(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.TokenOrder.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
    }

    function test_feeCaps_enforcedByHook() public {
        creatorFeeBps = 201;
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, goodSalt("fee"));
        bytes memory sig = sign2(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
        creatorFeeBps = 200;
        buybackShareBps = 10_001;
        t = ticket2(alice, goodSalt("fee2"));
        sig = sign2(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
    }

    function test_predictTokenAddress() public {
        bytes32 salt = goodSalt("predict");
        address predicted = lp2.predictTokenAddress("Stone Bench", "STONE", salt);
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, salt);
        assertEq(_create(t, alice, 0), predicted);
    }

    function test_admin() public {
        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        lp2.setQuote(address(wbnb), true, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        lp2.setRouter(bob, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        lp2.setSniperParams(1, 1);
        vm.stopPrank();

        vm.startPrank(owner);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setQuote(address(wbnb), true, -400_200, 0);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setQuote(address(wbnb), true, 0, 300_200);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setQuote(address(wbnb), true, 200, 0);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setQuote(address(wbnb), true, 100, 300);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setSniperParams(5_001, 60);
        vm.expectRevert(RuneLaunchpadV2.BadParams.selector);
        lp2.setSniperParams(100, 1 hours + 1);
        lp2.setSniperParams(1_000, 600);
        // delisting a quote token stops new launches in it
        lp2.setQuote(address(btcb), false, -299_400, -138_200);
        vm.stopPrank();
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(alice, goodSalt("x"));
        bytes memory sig = sign2(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpadV2.QuoteNotAllowed.selector);
        lp2.createToken{value: ETCH_FEE}(t, sig, 0, 0);
    }

    /// The highest start the launchpad accepts still fits the PoolManager's liquidity limit per tick.
    function test_extremeStartTicks_open() public {
        vm.prank(owner);
        lp2.setQuote(address(btcb), true, -400_000, 300_000);
        startTick = 300_000;
        address hi = launch2(alice, keccak256("max"), 0);
        startTick = -400_000;
        address lo = launch2(alice, keccak256("min"), 0);
        assertGt(lp2.coins(hi).liquidity, lp2.coins(lo).liquidity);
    }
}
