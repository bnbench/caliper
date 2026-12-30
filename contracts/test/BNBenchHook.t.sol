// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./utils/Base.sol";
import {Vm} from "forge-std/Vm.sol";
import {ExactSwapper} from "./utils/Mocks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {RuneToken} from "../src/RuneToken.sol";
import {BNBenchHook} from "../src/BNBenchHook.sol";
import {BNBenchRouter} from "../src/BNBenchRouter.sol";

contract BNBenchHookTest is Base {
    using StateLibrary for IPoolManager;

    bytes32 constant SALT = keccak256("hook-1");
    address token;
    PoolId id;

    function _launch() internal {
        token = launch(alice, SALT, 0);
        id = PoolId.wrap(lp.coins(token).poolId);
        vm.prank(bob);
        RuneToken(token).approve(address(router), type(uint256).max);
    }

    function _accrued() internal view returns (uint256) {
        return vault.creatorClaimable(token) + vault.protocolAccrued();
    }

    function test_buySell_feesInBtcb_matchQuotes() public {
        _launch();
        (uint256 qUsed, uint256 qOut) = router.quoteBuy(token, 0.1e18);
        assertEq(qUsed, 0.1e18);

        vm.prank(bob);
        uint256 out = router.buy(token, 0.1e18, qOut, bob);
        assertEq(out, qOut);
        assertEq(RuneToken(token).balanceOf(bob), out);
        assertEq(btcb.balanceOf(bob), 100e18 - 0.1e18);
        // 1% creator + 0.25% protocol of what the buyer paid
        assertEq(vault.creatorClaimable(token), 0.001e18);
        assertEq(vault.protocolAccrued(), 0.00025e18);

        (uint256 sUsed, uint256 sOut) = router.quoteSell(token, out);
        assertEq(sUsed, out);
        vm.prank(bob);
        uint256 back = router.sell(token, out, sOut, bob);
        assertEq(back, sOut);
        // round trip: about 2 x 1.25% lost to fees, and the price is back at the start
        assertApproxEqRel(back, 0.1e18 * 9875 / 10000 * 9875 / 10000, 0.001e18);
        (, int24 tick,,) = pm.getSlot0(id);
        assertEq(tick, lp.startTick());
        // every fee wei is backed: claims held by the hook + BTCB already in the vault
        assertEq(pm.balanceOf(address(hook), uint256(uint160(address(btcb)))), _accrued());
    }

    function test_slippage_andUnknownToken() public {
        _launch();
        (, uint256 qOut) = router.quoteBuy(token, 0.1e18);
        vm.prank(bob);
        vm.expectRevert(BNBenchRouter.Slippage.selector);
        router.buy(token, 0.1e18, qOut + 1, bob);
        vm.expectRevert(BNBenchRouter.UnknownToken.selector);
        router.quoteBuy(address(btcb), 1e18);
        vm.prank(bob);
        vm.expectRevert(BNBenchRouter.BnbDisabled.selector);
        router.buyWithBNB{value: 1 ether}(token, 0, bob);
    }

    function test_creatorFeeZero_protocolOnly() public {
        creatorFeeBps = 0;
        _launch();
        vm.prank(bob);
        router.buy(token, 1e18, 0, bob);
        assertEq(vault.creatorClaimable(token), 0);
        assertEq(vault.protocolAccrued(), 0.0025e18);
    }

    function test_antiSniper_decaysOnBuysOnly() public {
        antiSniper = true;
        _launch();
        (uint256 total, uint256 sniper) = hook.currentFeeBps(id, true);
        assertEq(sniper, 2_500);
        assertEq(total, 2_625);
        (total, sniper) = hook.currentFeeBps(id, false);
        assertEq(sniper, 0);
        assertEq(total, 125);

        // first-second buy: 25% surcharge + 1.25%; 75% of the surcharge to the creator
        vm.prank(bob);
        router.buy(token, 1e18, 0, bob);
        assertEq(_accrued(), 0.2625e18);
        assertEq(vault.protocolAccrued(), 0.0025e18 + 0.25e18 / 4);

        vm.warp(block.timestamp + 150); // half way: 12.5%
        (total, sniper) = hook.currentFeeBps(id, true);
        assertEq(sniper, 1_250);
        uint256 before = _accrued();
        vm.prank(bob);
        router.buy(token, 1e18, 0, bob);
        assertEq(_accrued() - before, 0.1375e18);

        // sells never pay it
        before = _accrued();
        uint256 bal = RuneToken(token).balanceOf(bob) / 2;
        (, uint256 gross) = router.quoteSell(token, bal);
        vm.prank(bob);
        router.sell(token, bal, 0, bob);
        assertApproxEqRel(_accrued() - before, gross * 125 / 9875, 0.0001e18);

        vm.warp(block.timestamp + 150); // over
        (total, sniper) = hook.currentFeeBps(id, true);
        assertEq(sniper, 0);
        assertEq(total, 125);
    }

    function test_antiSniperOff() public {
        _launch();
        (uint256 total, uint256 sniper) = hook.currentFeeBps(id, true);
        assertEq(sniper, 0);
        assertEq(total, 125);
    }

    /// Exact-output swaps through any v4 router: fee still in BTCB, on the right side.
    function test_exactOutput_bothSides() public {
        _launch();
        PoolKey memory key = lp.poolKey(token);
        ExactSwapper sw = new ExactSwapper(pm);
        vm.startPrank(bob);
        btcb.approve(address(sw), type(uint256).max);
        RuneToken(token).approve(address(sw), type(uint256).max);

        // exact-out buy: 1M tokens; BTCB is unspecified, fee taken in afterSwap on top of the pool's input
        uint256 b0 = btcb.balanceOf(bob);
        BalanceDelta d = sw.swap(key, false, int256(1_000_000e18));
        assertEq(RuneToken(token).balanceOf(bob), 1_000_000e18);
        uint256 paid = b0 - btcb.balanceOf(bob);
        assertEq(paid, uint256(uint128(-d.amount1())));
        assertApproxEqRel(_accrued(), paid * 125 / 10000, 0.0001e18);

        // exact-out sell: receive exactly 0.00001 BTCB; fee in beforeSwap, on top
        uint256 acc0 = _accrued();
        b0 = btcb.balanceOf(bob);
        sw.swap(key, true, int256(0.00001e18));
        assertEq(btcb.balanceOf(bob) - b0, 0.00001e18);
        assertApproxEqAbs(_accrued() - acc0, uint256(0.00001e18) * 125 / 9875, 2);
        vm.stopPrank();
    }

    /// Selling more than the pool can take back fills partly; the rest stays with the seller.
    function test_sell_partialFill() public {
        _launch();
        vm.prank(bob);
        uint256 got = router.buy(token, 0.01e18, 0, bob);
        // alice holds no tokens; give bob extra tokens straight from the launchpad's rounding dust is too
        // little, so sell twice what he bought via a second buyer's tokens
        vm.prank(alice);
        RuneToken(token).approve(address(router), type(uint256).max);
        vm.prank(alice);
        uint256 got2 = router.buy(token, 0.01e18, 0, alice);
        vm.prank(alice);
        RuneToken(token).transfer(bob, got2);
        uint256 all = got + got2;

        // the pool can take back everything that was bought, and nothing more
        (uint256 used,) = router.quoteSell(token, all + 1e18);
        assertApproxEqAbs(used, all, 1e6);
    }

    // ---------------------------------------------------------------------------------------------
    // Price floor and full-fill guards
    // ---------------------------------------------------------------------------------------------

    function _sqrtStart() internal view returns (uint160) {
        return TickMath.getSqrtPriceAtTick(lp.startTick());
    }

    function _sqrtPrice() internal view returns (uint160 p) {
        (p,,,) = pm.getSlot0(id);
    }

    /// The PoolManager wraps a hook's revert; check the hook error inside it.
    function _assertHookRevert(bytes memory err, bytes4 expected) internal pure {
        bytes memory body = new bytes(err.length - 4);
        for (uint256 i; i < body.length; ++i) {
            body[i] = err[i + 4];
        }
        (,, bytes memory reason,) = abi.decode(body, (address, bytes4, bytes, bytes));
        assertEq(bytes4(reason), expected, "hook error");
    }

    function _swapper() internal returns (ExactSwapper sw) {
        sw = new ExactSwapper(pm);
        for (uint256 i; i < 2; ++i) {
            vm.startPrank(i == 0 ? bob : makeAddr("eve"));
            btcb.approve(address(sw), type(uint256).max);
            RuneToken(token).approve(address(sw), type(uint256).max);
            vm.stopPrank();
        }
    }

    /// A fresh coin: somebody holding nothing "sells" through a router with no price limit. Without the
    /// floor this cost nothing, traded nothing and left the pool price at the bottom of the tick range.
    function test_priceFloor_freshCoin_noFreeSell() public {
        _launch();
        PoolKey memory key = lp.poolKey(token);
        ExactSwapper sw = _swapper();
        address eve = makeAddr("eve");
        (, uint256 q0) = router.quoteBuy(token, 0.01e18);

        vm.startPrank(eve);
        try sw.swap(key, true, -int256(1e18)) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHook.BelowStartPrice.selector);
        }
        // our router: nothing to sell into, so nothing happens
        RuneToken(token).approve(address(router), type(uint256).max);
        assertEq(router.sell(token, 1e18, 0, eve), 0);
        vm.stopPrank();
        (uint256 used, uint256 out) = router.quoteSell(token, 1e18);
        assertEq(used, 0);
        assertEq(out, 0);

        assertEq(_sqrtPrice(), _sqrtStart());
        (, uint256 q1) = router.quoteBuy(token, 0.01e18);
        assertEq(q1, q0);
    }

    /// Selling more than the pool can take back: a router with no price limit reverts; ours fills what
    /// the pool takes and stops exactly at the opening price.
    function test_priceFloor_oversizedSell() public {
        _launch();
        PoolKey memory key = lp.poolKey(token);
        ExactSwapper sw = _swapper();
        (, uint256 q0) = router.quoteBuy(token, 0.01e18);
        vm.startPrank(bob);
        uint256 got = router.buy(token, 0.01e18, 0, bob);

        try sw.swap(key, true, -int256(got + 1e18)) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHook.BelowStartPrice.selector);
        }
        // exact-out sell for more BTCB than the pool holds: it cannot fill
        try sw.swap(key, true, int256(1e18)) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHook.PartialFill.selector);
        }

        // our router stops at the opening price instead: it would take back what was bought (the pool
        // rounds in its own favour, so a wei more) and leave the rest with the seller
        (uint256 used,) = router.quoteSell(token, got + 1e18);
        assertApproxEqAbs(used, got, 1e6);

        uint256 b0 = btcb.balanceOf(bob);
        uint256 back = router.sell(token, got, 0, bob);
        vm.stopPrank();
        assertEq(btcb.balanceOf(bob) - b0, back);
        assertGt(back, 0);
        assertEq(RuneToken(token).balanceOf(bob), 0);
        assertGe(_sqrtPrice(), _sqrtStart());

        // the pool is whole again: the next buyer gets the opening price
        (, uint256 q1) = router.quoteBuy(token, 0.01e18);
        assertApproxEqAbs(q1, q0, 1e6);
        vm.prank(alice);
        router.buy(token, 0.01e18, 0, alice);
        assertGt(_sqrtPrice(), _sqrtStart());
    }

    /// The fee of a swap that names its BTCB amount is taken on the whole amount up front, so such a
    /// swap may not stop early at a price limit (it used to keep the fee on the part it never swapped).
    function test_btcbSpecified_mustFillCompletely() public {
        _launch();
        PoolKey memory key = lp.poolKey(token);
        ExactSwapper sw = _swapper();
        uint160 near = TickMath.getSqrtPriceAtTick(lp.startTick() + 200);
        vm.startPrank(bob);

        // exact-in buy of 1 BTCB that a price limit stops after about 0.0005 BTCB
        try sw.swapWithLimit(key, false, -int256(1e18), near) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHook.PartialFill.selector);
        }
        // the same limit with an amount that fits is fine, and pays the fee on exactly that amount
        sw.swapWithLimit(key, false, -int256(0.0001e18), near);
        assertEq(_accrued(), 0.0001e18 * 125 / 10000);

        // exact-out sell that a price limit above the floor stops early
        router.buy(token, 0.01e18, 0, bob);
        uint160 mid = uint160((uint256(_sqrtPrice()) + _sqrtStart()) / 2);
        try sw.swapWithLimit(key, true, int256(0.009e18), mid) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHook.PartialFill.selector);
        }
        vm.stopPrank();
    }

    function testFuzz_tradesStayBacked(uint256[8] memory amts, bool[8] memory sides) public {
        antiSniper = true;
        _launch();
        for (uint256 i; i < 8; ++i) {
            vm.warp(block.timestamp + 37);
            if (sides[i]) {
                uint256 a = bound(amts[i], 1e9, 5e18);
                vm.prank(bob);
                router.buy(token, a, 0, bob);
            } else {
                uint256 bal = RuneToken(token).balanceOf(bob);
                if (bal == 0) continue;
                uint256 a = bound(amts[i], 1, bal);
                vm.prank(bob);
                router.sell(token, a, 0, bob);
            }
        }
        // claims == accrued, and the PoolManager holds at least the pool's BTCB + the claims
        uint256 claims = pm.balanceOf(address(hook), uint256(uint160(address(btcb))));
        assertEq(claims, _accrued());
        if (vault.creatorClaimable(token) > 0) vault.claimCreator(token);
        if (vault.protocolAccrued() > vault.protocolClaimed()) vault.claimProtocol();
        assertEq(pm.balanceOf(address(hook), uint256(uint160(address(btcb)))), 0);
        // the seller can always exit: sell everything left
        uint256 left = RuneToken(token).balanceOf(bob);
        if (left > 0) {
            vm.prank(bob);
            router.sell(token, left, 0, bob);
        }
        assertEq(RuneToken(token).balanceOf(bob), 0);
        assertGe(_sqrtPrice(), _sqrtStart());
    }

    // ---------------------------------------------------------------------------------------------
    // Buyback pools: the creator fee buys the coin and locks it at the dead address
    // ---------------------------------------------------------------------------------------------

    function _locked() internal view returns (uint256) {
        return pm.balanceOf(hook.BUYBACK_SINK(), uint256(uint160(token)));
    }

    function _claims() internal view returns (uint256) {
        return pm.balanceOf(address(hook), uint256(uint160(address(btcb))));
    }

    function test_buyback_buyLocksCoins_creatorGetsNothing() public {
        buyback = true;
        _launch();
        uint160 before = _sqrtPrice();
        vm.recordLogs();
        vm.prank(bob);
        uint256 out = router.buy(token, 1e18, 0, bob);
        assertGt(out, 0);
        // creator part (1%) went into the coin, not to the creator; protocol 0.25% as usual
        assertEq(vault.creatorClaimable(token), 0);
        assertEq(vault.protocolAccrued(), 0.0025e18);
        assertGt(_locked(), 0);
        // the hook's claims back exactly the protocol's share: the buyback's BTCB was settled from them
        assertEq(_claims(), vault.protocolAccrued());
        assertGt(_sqrtPrice(), before);
        // Buyback event: 0.01 BTCB spent, the locked coins bought
        bytes32 sig = keccak256("Buyback(address,uint256,uint256,uint160)");
        bool seen;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != sig) continue;
            (uint256 spent, uint256 got,) = abi.decode(logs[i].data, (uint256, uint256, uint160));
            assertEq(spent, 0.01e18);
            assertEq(got, _locked());
            seen = true;
        }
        assertTrue(seen);
        // the buyer still got exactly the quote's price for their own trade (the buyback runs after it)
        assertEq(RuneToken(token).balanceOf(bob), out);
    }

    function test_buyback_quoteMatchesBuy() public {
        buyback = true;
        _launch();
        (, uint256 qOut) = router.quoteBuy(token, 0.3e18);
        vm.prank(bob);
        uint256 out = router.buy(token, 0.3e18, qOut, bob);
        assertEq(out, qOut);
    }

    function test_buyback_onSells_andExit() public {
        buyback = true;
        _launch();
        vm.prank(bob);
        uint256 out = router.buy(token, 1e18, 0, bob);
        uint256 lockedAfterBuy = _locked();
        vm.prank(bob);
        router.sell(token, out / 2, 0, bob);
        assertGt(_locked(), lockedAfterBuy, "sell fee bought more");
        // bob can always sell the rest: the locked coins never come back to the pool
        uint256 left = RuneToken(token).balanceOf(bob);
        vm.prank(bob);
        router.sell(token, left, 0, bob);
        assertEq(RuneToken(token).balanceOf(bob), 0);
        assertGe(_sqrtPrice(), _sqrtStart());
        assertEq(vault.creatorClaimable(token), 0);
        assertEq(_claims(), vault.protocolAccrued() - vault.protocolClaimed());
    }

    function test_buyback_exactOutput_bothSides() public {
        buyback = true;
        _launch();
        PoolKey memory key = lp.poolKey(token);
        ExactSwapper sw = new ExactSwapper(pm);
        vm.startPrank(bob);
        btcb.approve(address(sw), type(uint256).max);
        RuneToken(token).approve(address(sw), type(uint256).max);
        // exact-out buy: fee in afterSwap
        sw.swap(key, false, int256(1_000_000e18));
        assertEq(RuneToken(token).balanceOf(bob), 1_000_000e18);
        uint256 l1 = _locked();
        assertGt(l1, 0);
        // exact-out sell: fee in beforeSwap
        uint256 b0 = btcb.balanceOf(bob);
        sw.swap(key, true, int256(0.00001e18));
        assertEq(btcb.balanceOf(bob) - b0, 0.00001e18);
        assertGt(_locked(), l1);
        vm.stopPrank();
        assertEq(vault.creatorClaimable(token), 0);
        assertEq(_claims(), vault.protocolAccrued());
    }

    function test_buyback_devBuyAtLaunch() public {
        buyback = true;
        token = launch(alice, SALT, 0.5e18);
        id = PoolId.wrap(lp.coins(token).poolId);
        assertGt(RuneToken(token).balanceOf(alice), 0);
        assertGt(_locked(), 0);
        assertEq(vault.creatorClaimable(token), 0);
    }

    function test_creatorPool_locksNothing() public {
        _launch();
        vm.prank(bob);
        router.buy(token, 1e18, 0, bob);
        assertEq(_locked(), 0);
        assertEq(vault.creatorClaimable(token), 0.01e18);
    }

    function testFuzz_buybackStaysBacked(uint256[8] memory amts, bool[8] memory sides) public {
        buyback = true;
        antiSniper = true;
        _launch();
        for (uint256 i; i < 8; ++i) {
            vm.warp(block.timestamp + 37);
            if (sides[i]) {
                uint256 a = bound(amts[i], 1e9, 5e18);
                vm.prank(bob);
                router.buy(token, a, 0, bob);
            } else {
                uint256 bal = RuneToken(token).balanceOf(bob);
                if (bal == 0) continue;
                uint256 a = bound(amts[i], 1, bal);
                vm.prank(bob);
                router.sell(token, a, 0, bob);
            }
        }
        assertEq(vault.creatorClaimable(token), 0);
        // claims cover the protocol's share (plus any buyback too small to buy a token wei)
        assertGe(_claims(), vault.protocolAccrued());
        if (vault.protocolAccrued() > 0) vault.claimProtocol();
        uint256 left = RuneToken(token).balanceOf(bob);
        if (left > 0) {
            vm.prank(bob);
            router.sell(token, left, 0, bob);
        }
        assertEq(RuneToken(token).balanceOf(bob), 0);
        assertGe(_sqrtPrice(), _sqrtStart());
        // every token is somewhere: pool, dead address, or the launchpad's rounding
        assertEq(RuneToken(token).totalSupply(), 1_000_000_000e18);
    }
}
