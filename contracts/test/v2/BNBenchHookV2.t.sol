// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseV2} from "./BaseV2.sol";
import {DataSwapper, RogueLaunchpad} from "./MocksV2.sol";
import {MockERC20} from "../utils/Mocks.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BNBenchHookV2} from "../../src/v2/BNBenchHookV2.sol";
import {FeeVaultV2} from "../../src/v2/FeeVaultV2.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";

contract BNBenchHookV2Test is BaseV2 {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal token;
    PoolId internal id;
    PoolKey internal key;
    DataSwapper internal sw;

    function _launch() internal {
        token = launch2(alice, keccak256("hook2"), 0);
        id = poolId2(token);
        key = lp2.poolKey(token);
        sw = new DataSwapper(pm);
        address[3] memory users = [alice, bob, carol];
        for (uint256 i; i < users.length; ++i) {
            vm.startPrank(users[i]);
            btcb.approve(address(sw), type(uint256).max);
            IERC20(token).approve(address(sw), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _b() internal view returns (address) {
        return address(btcb);
    }

    /// Everything the vault owes in BTCB: this coin's creator, the protocol and the test referrer.
    function _owed() internal view returns (uint256) {
        return vault2.creatorClaimable(token) + vault2.protocolClaimable(_b())
            + vault2.referralClaimable(referrer, _b());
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
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(reason), expected, "hook error");
    }

    // ---------------------------------------------------------------------------------------------
    // Fees, quotes, the dial
    // ---------------------------------------------------------------------------------------------

    function test_buySell_feesInBtcb_matchQuotes() public {
        _launch();
        (uint256 qUsed, uint256 qOut) = router2.quoteBuy(token, 0.1e18);
        assertEq(qUsed, 0.1e18);
        vm.prank(bob);
        uint256 out = router2.buy(token, 0.1e18, qOut, bob, address(0));
        assertEq(out, qOut);
        assertEq(IERC20(token).balanceOf(bob), out);
        // 1% creator + 0.25% protocol of what the buyer paid
        assertEq(vault2.creatorClaimable(token), 0.001e18);
        assertEq(vault2.protocolClaimable(_b()), 0.00025e18);

        (uint256 sUsed, uint256 sOut) = router2.quoteSell(token, out, address(0));
        assertEq(sUsed, out);
        vm.prank(bob);
        uint256 back = router2.sell(token, out, sOut, bob, address(0));
        assertEq(back, sOut);
        assertApproxEqRel(back, 0.1e18 * 9875 / 10000 * 9875 / 10000, 0.001e18);
        (, int24 tick,,) = pm.getSlot0(id);
        assertEq(tick, startTick);
        // every fee wei is backed by the hook's claims
        assertEq(claims(_b()), _owed());
    }

    function test_feeDial_halfToBuyback() public {
        buybackShareBps = 5_000;
        _launch();
        vm.prank(bob);
        router2.buy(token, 0.1e18, 0, bob, address(0));
        // the creator's 1% is split: half accrues, half bought the coin back and locked it
        assertEq(vault2.creatorClaimable(token), 0.0005e18);
        assertEq(vault2.protocolClaimable(_b()), 0.00025e18);
        uint256 locked = pm.balanceOf(DEAD, uint256(uint160(token)));
        assertGt(locked, 0);
        // the hook kept nothing beyond what the vault owes
        assertEq(claims(_b()), _owed());
        BNBenchHookV2.PoolConfig memory c = hook2.poolConfig(id);
        assertEq(c.buybackShareBps, 5_000);
    }

    function test_feeDial_allToBuyback_andNone() public {
        buybackShareBps = 10_000;
        _launch();
        vm.prank(bob);
        router2.buy(token, 0.1e18, 0, bob, address(0));
        assertEq(vault2.creatorClaimable(token), 0);
        assertEq(vault2.protocolClaimable(_b()), 0.00025e18);
        uint256 lockedAll = pm.balanceOf(DEAD, uint256(uint160(token)));

        buybackShareBps = 0;
        address plain = launch2(alice, keccak256("plain"), 0);
        vm.prank(bob);
        router2.buy(plain, 0.1e18, 0, bob, address(0));
        assertEq(pm.balanceOf(DEAD, uint256(uint160(plain))), 0);
        assertGt(lockedAll, 0);
    }

    function test_buyback_raisesTheFloor_forEveryoneElse() public {
        buybackShareBps = 10_000;
        _launch();
        vm.prank(bob);
        uint256 got = router2.buy(token, 0.5e18, 0, bob, address(0));
        // bob sells everything: the price cannot return to the start, the locked coins never come back
        vm.prank(bob);
        router2.sell(token, got, 0, bob, address(0));
        assertGt(_sqrtPrice(), TickMath.getSqrtPriceAtTick(startTick));
    }

    // ---------------------------------------------------------------------------------------------
    // Sitter discount
    // ---------------------------------------------------------------------------------------------

    function _sitterPool() internal returns (uint256 got) {
        creatorFeeBps = 200;
        sitterDiscountBps = 5_000;
        _launch();
        vm.prank(bob);
        got = router2.buy(token, 0.2e18, 0, bob, address(0));
    }

    /// Sell `amount` from `who`'s wallet and return the fee rate it paid, in bps x 100.
    function _sellRate(address who, uint256 amount) internal returns (uint256 rate) {
        uint256 owedBefore = _owed();
        vm.prank(who);
        uint256 out = router2.sell(token, amount, 0, who, address(0));
        uint256 fee = _owed() - owedBefore;
        rate = fee * 1_000_000 / (out + fee);
    }

    function test_sitter_feeFallsWithSeatTime() public {
        uint256 got = _sitterPool();
        assertEq(hook2.sellFeeBps(id, bob, got), 225, "no seat yet");
        assertApproxEqAbs(_sellRate(bob, got / 10), 22_500, 1);

        vm.warp(block.timestamp + 15 days);
        assertEq(hook2.sellFeeBps(id, bob, got / 10), 175, "half way: a quarter of the 2% waived");
        assertApproxEqAbs(_sellRate(bob, got / 10), 17_500, 1);

        vm.warp(block.timestamp + 15 days);
        assertEq(hook2.sellFeeBps(id, bob, got / 10), 125, "30 days: half of the 2% waived");
        assertApproxEqAbs(_sellRate(bob, got / 10), 12_500, 1);

        vm.warp(block.timestamp + 300 days);
        assertEq(hook2.sellFeeBps(id, bob, got / 10), 125, "never below the pool's floor rate");
        // buys never get it
        (uint256 buyBps,) = hook2.currentFeeBps(id, true);
        assertEq(buyBps, 225);
    }

    function test_sitter_fullDiscount_leavesTheProtocolFee() public {
        creatorFeeBps = 200;
        sitterDiscountBps = 10_000;
        _launch();
        vm.prank(bob);
        uint256 got = router2.buy(token, 0.2e18, 0, bob, address(0));
        vm.warp(block.timestamp + 31 days);
        uint256 creatorBefore = vault2.creatorClaimable(token);
        assertApproxEqAbs(_sellRate(bob, got / 2), 2_500, 1);
        assertEq(vault2.creatorClaimable(token), creatorBefore, "creator part fully waived");
    }

    function test_sitter_buyingMore_dilutesIt() public {
        uint256 got = _sitterPool();
        vm.warp(block.timestamp + 30 days);
        vm.prank(bob);
        uint256 more = router2.buy(token, 0.2e18, 0, bob, address(0));
        uint256 seatNow = seat(token, bob);
        assertLt(seatNow, 30 days);
        assertGt(seatNow, 0);
        uint256 expected = 225 - 200 * 5_000 * seatNow / (10_000 * 30 days);
        assertEq(hook2.sellFeeBps(id, bob, got + more), expected);
    }

    function test_sitter_followsTheWalletTheCoinsComeFrom() public {
        uint256 got = _sitterPool();
        vm.warp(block.timestamp + 30 days);
        // carol buys now. Bob, 30 days seated, signs the transaction, but the coins are carol's
        vm.prank(carol);
        uint256 fresh = router2.buy(token, 0.05e18, 0, carol, address(0));
        assertLt(fresh, got);
        uint256 owedBefore = _owed();
        vm.prank(carol, bob);
        uint256 out = router2.sell(token, fresh / 2, 0, carol, address(0));
        uint256 fee = _owed() - owedBefore;
        assertApproxEqAbs(fee * 1_000_000 / (out + fee), 22_500, 1, "full fee: the seat read is carol's");

        // giving the coins to bob to sell dilutes bob's own seat in proportion: nothing is gained
        uint256 rest = IERC20(token).balanceOf(carol);
        vm.prank(carol);
        IERC20(token).transfer(bob, rest);
        uint256 seatNow = seat(token, bob);
        assertLt(seatNow, 30 days);
        assertEq(hook2.sellFeeBps(id, bob, rest), 225 - 200 * 5_000 * seatNow / (10_000 * 30 days));
        // and the view gives no discount to a seller who holds less than it sells
        assertEq(hook2.sellFeeBps(id, bob, got + rest + 1), 225);
    }

    /// A router the owner has not listed can name any seller it likes: the hook does not listen.
    function test_sitter_onlyListedRoutersNameTheSeller() public {
        uint256 got = _sitterPool();
        vm.warp(block.timestamp + 30 days);
        uint256 owedBefore = _owed();
        vm.prank(bob);
        sw.swap(key, true, -int256(got / 10), abi.encode(address(0), bob));
        uint256 fee = _owed() - owedBefore;
        // exact-in sell: fee is a share of what the pool paid out
        (, uint256 plain) = router2.quoteSell(token, got / 10, address(0));
        (, uint256 seated) = router2.quoteSell(token, got / 10, bob);
        assertGt(seated, plain, "our router would have given bob the discount");
        assertGt(fee, 0);
        vm.prank(bob);
        uint256 viaOurs = router2.sell(token, got / 10, 0, bob, address(0));
        uint256 fee2 = _owed() - owedBefore - fee;
        assertApproxEqAbs(fee2 * 1_000_000 / (viaOurs + fee2), 12_500, 1);
        assertGt(fee * 1_000_000 / (viaOurs + fee2), 22_000, "the unlisted router paid about the full rate");

        // listing is the owner's call, and can be undone
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        vm.prank(bob);
        hook2.setSitterRouter(address(sw), true);
        vm.prank(owner);
        hook2.setSitterRouter(address(router2), false);
        assertApproxEqAbs(_sellRate(bob, got / 10), 22_500, 1);
    }

    /// The quote for a seller matches what that seller then gets.
    function test_sitter_quoteMatchesSell() public {
        uint256 got = _sitterPool();
        vm.warp(block.timestamp + 20 days);
        (uint256 used, uint256 out) = router2.quoteSell(token, got / 3, bob);
        vm.prank(bob);
        assertEq(router2.sell(token, got / 3, out, bob, address(0)), out);
        assertEq(used, got / 3);
    }

    function test_sitter_exactOutSell_paysFull() public {
        uint256 got = _sitterPool();
        got;
        vm.warp(block.timestamp + 30 days);
        uint256 owedBefore = _owed();
        vm.prank(owner);
        hook2.setSitterRouter(address(sw), true);
        vm.prank(bob);
        sw.swap(key, true, int256(0.01e18), abi.encode(address(0), bob)); // sell for exactly 0.01 BTCB
        uint256 fee = _owed() - owedBefore;
        assertApproxEqAbs(fee * 1_000_000 / (0.01e18 + fee), 22_500, 1);
    }

    function test_sitter_offByDefault() public {
        creatorFeeBps = 200;
        _launch();
        vm.prank(bob);
        uint256 got = router2.buy(token, 0.2e18, 0, bob, address(0));
        vm.warp(block.timestamp + 60 days);
        assertEq(hook2.sellFeeBps(id, bob, got), 225);
        assertApproxEqAbs(_sellRate(bob, got / 2), 22_500, 1);
    }

    // ---------------------------------------------------------------------------------------------
    // Referrals
    // ---------------------------------------------------------------------------------------------

    function test_referral_sharesTheProtocolPart() public {
        _launch();
        vm.prank(bob);
        uint256 got = router2.buy(token, 0.1e18, 0, bob, referrer);
        // protocol part 0.00025: 30% to the referrer, the creator's 1% untouched
        assertEq(vault2.creatorClaimable(token), 0.001e18);
        assertEq(vault2.referralClaimable(referrer, _b()), 0.000075e18);
        assertEq(vault2.protocolClaimable(_b()), 0.000175e18);

        // the trader pays the same with or without a referrer
        address other = launch2(alice, keccak256("other"), 0);
        vm.prank(carol);
        assertEq(router2.buy(other, 0.1e18, 0, carol, address(0)), got);

        // sells credit it too; anyone can trigger the payout, which goes to the referrer
        vm.prank(bob);
        router2.sell(token, got, 0, bob, referrer);
        uint256 due = vault2.referralClaimable(referrer, _b());
        assertGt(due, 0.000075e18);
        vm.prank(carol);
        assertEq(vault2.claimReferral(referrer, _b()), due);
        assertEq(btcb.balanceOf(referrer), due);
        vm.expectRevert(FeeVaultV2.NothingToClaim.selector);
        vault2.claimReferral(referrer, _b());
    }

    function test_referral_oddHookDataIsIgnored() public {
        _launch();
        bytes[4] memory odd = [
            bytes(hex"01"),
            abi.encodePacked(referrer), // 20 bytes
            abi.encode(referrer, uint256(1), uint256(2)), // three words
            abi.encode(uint256(1) << 200) // 32 bytes, not an address
        ];
        for (uint256 i; i < odd.length; ++i) {
            vm.prank(bob);
            sw.swap(key, false, -int256(0.01e18), odd[i]);
        }
        vm.prank(bob);
        sw.swap(key, false, -int256(0.01e18), abi.encode(address(0)));
        assertEq(vault2.referralClaimable(referrer, _b()), 0);
        assertEq(vault2.protocolClaimable(_b()), 5 * 0.000025e18);
        // a third-party router that passes a referrer the right way works like ours, in the one-word
        // form or the two-word form (referrer, seller)
        vm.prank(bob);
        sw.swap(key, false, -int256(0.01e18), abi.encode(referrer));
        assertEq(vault2.referralClaimable(referrer, _b()), 0.0000075e18);
        vm.prank(bob);
        sw.swap(key, false, -int256(0.01e18), abi.encode(referrer, bob));
        assertEq(vault2.referralClaimable(referrer, _b()), 0.000015e18);
    }

    function test_referralShare_ownerSets_withinCap() public {
        _launch();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        vm.prank(bob);
        hook2.setReferralShare(1);
        vm.startPrank(owner);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        hook2.setReferralShare(5_001);
        hook2.setReferralShare(5_000);
        vm.stopPrank();
        vm.prank(bob);
        router2.buy(token, 0.1e18, 0, bob, referrer);
        assertEq(vault2.referralClaimable(referrer, _b()), 0.000125e18);
        vm.prank(owner);
        hook2.setReferralShare(0);
        vm.prank(bob);
        router2.buy(token, 0.1e18, 0, bob, referrer);
        assertEq(vault2.referralClaimable(referrer, _b()), 0.000125e18, "off: nothing more");
    }

    // ---------------------------------------------------------------------------------------------
    // Anti-sniper
    // ---------------------------------------------------------------------------------------------

    function test_antiSniper_decays_devBuyExempt() public {
        antiSniper = true;
        btcb.mint(alice, 1e18);
        token = launch2(alice, keccak256("sniper"), 0.1e18);
        id = poolId2(token);
        // the dev buy paid the base fee only
        assertEq(vault2.creatorClaimable(token), 0.001e18);
        (uint256 total, uint256 sniper) = hook2.currentFeeBps(id, true);
        assertEq(sniper, 2_500);
        assertEq(total, 2_625);
        vm.warp(block.timestamp + 150);
        (total, sniper) = hook2.currentFeeBps(id, true);
        assertEq(sniper, 1_250);
        uint256 p0 = vault2.protocolClaimable(_b());
        uint256 c0 = vault2.creatorClaimable(token);
        vm.prank(bob);
        router2.buy(token, 0.1e18, 0, bob, address(0));
        // fee 13.75%: protocol 0.25% + a quarter of 12.5%, creator 1% + three quarters of it
        assertEq(vault2.protocolClaimable(_b()) - p0, 0.1e18 * (25 * 4 + 1_250) / 40_000);
        assertEq(vault2.creatorClaimable(token) - c0, 0.1e18 * 1_375 / 10_000 - 0.1e18 * (25 * 4 + 1_250) / 40_000);
        (total, sniper) = hook2.currentFeeBps(id, false);
        assertEq(total, 125, "sells never pay it");
        vm.warp(block.timestamp + 150);
        (total, sniper) = hook2.currentFeeBps(id, true);
        assertEq(total, 125);
    }

    // ---------------------------------------------------------------------------------------------
    // Price floor and full fill
    // ---------------------------------------------------------------------------------------------

    function test_priceFloor_andPartialFill() public {
        _launch();
        address eve = makeAddr("eve");
        vm.startPrank(eve);
        try sw.swap(key, true, -int256(1e18), "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.BelowStartPrice.selector);
        }
        // our router on a pool still at its opening price: nothing to sell into, so nothing happens
        assertEq(router2.sell(token, 1e18, 0, eve, address(0)), 0);
        vm.stopPrank();
        vm.startPrank(bob);
        uint256 got = router2.buy(token, 0.01e18, 0, bob, address(0));
        try sw.swap(key, true, -int256(got + 1e18), "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.BelowStartPrice.selector);
        }
        try sw.swap(key, true, int256(1e18), "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.PartialFill.selector);
        }
        // an exact-in buy stopped by a price limit
        uint160 limit = _sqrtPrice() + 1;
        try sw.swapWithLimit(key, false, -int256(1e18), limit, "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.PartialFill.selector);
        }
        // our router sells what the pool can take and stops at the opening price
        (uint256 used,) = router2.quoteSell(token, got + 1e18, address(0));
        assertApproxEqAbs(used, got, 1e6);
        // (the pool rounds in its own favour, so returning to the exact start would take a wei more than
        // was ever bought: selling the whole bag lands a hair above it)
        router2.sell(token, got, 0, bob, address(0));
        vm.stopPrank();
        assertGe(_sqrtPrice(), TickMath.getSqrtPriceAtTick(startTick));
        assertApproxEqRel(_sqrtPrice(), TickMath.getSqrtPriceAtTick(startTick), 1e9);
    }

    // ---------------------------------------------------------------------------------------------
    // The lock, and other launchpads
    // ---------------------------------------------------------------------------------------------

    function _rogue() internal returns (RogueLaunchpad rogue, MockERC20 coin, PoolKey memory k) {
        rogue = new RogueLaunchpad(pm, hook2);
        coin = new MockERC20("Rogue", "RG", 18);
        coin.mint(address(rogue), 1_000_000_000e18);
        k = rogue.key(address(coin), _b());
    }

    function _params(uint16 creator) internal pure returns (BNBenchHookV2.PoolParams memory p) {
        p.creatorFeeBps = creator;
    }

    function test_unlistedLaunchpad_cannotRegister() public {
        (RogueLaunchpad rogue,, PoolKey memory k) = _rogue();
        vm.expectRevert(BNBenchHookV2.OnlyLaunchpad.selector);
        rogue.register(k, _params(100), alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        vm.prank(bob);
        hook2.setLaunchpad(address(rogue), true);
    }

    function test_listedLaunchpad_cannotRemoveItsOwnLiquidity() public {
        (RogueLaunchpad rogue,, PoolKey memory k) = _rogue();
        vm.prank(owner);
        hook2.setLaunchpad(address(rogue), true);
        rogue.register(k, _params(100), alice);
        rogue.initialize(k, -200_000);
        rogue.modify(k, -200_000, int256(1e20));
        assertGt(pm.getLiquidity(k.toId()), 0);

        try rogue.modify(k, -200_000, -int256(1e20)) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.LiquidityLocked.selector);
        }
        try rogue.modify(k, -200_000, 0) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.LiquidityLocked.selector);
        }
        assertEq(pm.getLiquidity(k.toId()), 1e20);
    }

    function test_listedLaunchpad_cannotTouchAnotherPool() public {
        _launch();
        (RogueLaunchpad rogue, MockERC20 coin,) = _rogue();
        vm.prank(owner);
        hook2.setLaunchpad(address(rogue), true);
        uint128 before = pm.getLiquidity(id);

        // add liquidity to, or re-register, a pool that belongs to the real launchpad
        try rogue.modify(key, startTick, int256(1e20)) {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, BNBenchHookV2.OnlyLaunchpad.selector);
        }
        vm.expectRevert(BNBenchHookV2.BadPool.selector);
        rogue.register(key, _params(0), address(rogue));
        // a second pool for the same coin, against another quote token
        MockERC20 q2 = new MockERC20("Q2", "Q2", 18);
        if (uint160(address(q2)) > uint160(token)) {
            PoolKey memory second = rogue.key(token, address(q2));
            vm.expectRevert(FeeVaultV2.AlreadyRegistered.selector);
            rogue.register(second, _params(0), address(rogue));
        }
        assertEq(pm.getLiquidity(id), before);
        assertEq(vault2.creatorOf(token), alice);

        // a pool registered by one launchpad cannot be initialized by anyone else
        PoolKey memory k = rogue.key(address(coin), _b());
        rogue.register(k, _params(100), alice);
        vm.expectRevert();
        pm.initialize(k, TickMath.getSqrtPriceAtTick(-200_000));
        // and a pool nobody registered cannot be opened on this hook at all
        MockERC20 stray = new MockERC20("Stray", "ST", 18);
        PoolKey memory strayKey = rogue.key(address(stray), _b());
        vm.expectRevert();
        pm.initialize(strayKey, TickMath.getSqrtPriceAtTick(-200_000));
    }

    function test_launchpad_boundByHookCaps_andDelisting() public {
        (RogueLaunchpad rogue,, PoolKey memory k) = _rogue();
        vm.prank(owner);
        hook2.setLaunchpad(address(rogue), true);
        BNBenchHookV2.PoolParams memory p = _params(201);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = _params(100);
        p.buybackShareBps = 10_001;
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p.buybackShareBps = 0;
        p.sitterDiscountBps = 10_001;
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p.sitterDiscountBps = 0;
        p.sniperFeeBps = 5_001;
        p.sniperDuration = 60;
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p.sniperFeeBps = 100;
        p.sniperDuration = 0;
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        // an LP fee is not allowed either: the hook is the only fee
        PoolKey memory withFee = k;
        withFee.fee = 3000;
        vm.expectRevert(BNBenchHookV2.BadPool.selector);
        rogue.register(withFee, _params(100), alice);

        vm.prank(owner);
        hook2.setLaunchpad(address(rogue), false);
        vm.expectRevert(BNBenchHookV2.OnlyLaunchpad.selector);
        rogue.register(k, _params(100), alice);
    }

    function test_delisting_leavesLivePoolsTrading() public {
        _launch();
        vm.prank(owner);
        hook2.setLaunchpad(address(lp2), false);
        vm.startPrank(bob);
        uint256 got = router2.buy(token, 0.1e18, 0, bob, address(0));
        assertGt(router2.sell(token, got, 0, bob, address(0)), 0);
        vm.stopPrank();
    }

    function test_onlyPoolManager_callsCallbacks() public {
        _launch();
        vm.expectRevert(BNBenchHookV2.OnlyPoolManager.selector);
        hook2.beforeInitialize(address(lp2), key, 1);
        vm.expectRevert(BNBenchHookV2.OnlyPoolManager.selector);
        hook2.unlockCallback(abi.encode(_b(), uint256(1)));
    }

    // ---------------------------------------------------------------------------------------------
    // Vault
    // ---------------------------------------------------------------------------------------------

    function test_claims_payCreatorProtocolAndRoute() public {
        _launch();
        vm.prank(bob);
        router2.buy(token, 1e18, 0, bob, referrer);
        assertEq(btcb.balanceOf(address(vault2)), 0, "fees still sit in the PoolManager");
        uint256 a0 = btcb.balanceOf(alice);
        vm.prank(carol);
        assertEq(vault2.claimCreator(token), 0.01e18);
        assertEq(btcb.balanceOf(alice) - a0, 0.01e18);
        assertEq(vault2.claimProtocol(_b()), 0.00175e18);
        assertEq(btcb.balanceOf(protocol), 0.00175e18);
        assertEq(vault2.claimReferral(referrer, _b()), 0.00075e18);
        assertEq(btcb.balanceOf(address(vault2)), 0);
        assertEq(claims(_b()), 0);

        // a route, set once by the creator
        address[] memory to = new address[](2);
        uint16[] memory bps = new uint16[](2);
        (to[0], to[1], bps[0], bps[1]) = (bob, carol, 2_500, 7_500);
        vm.prank(bob);
        vm.expectRevert(FeeVaultV2.OnlyCreator.selector);
        vault2.setRoute(token, to, bps);
        vm.startPrank(alice);
        vault2.setRoute(token, to, bps);
        vm.expectRevert(FeeVaultV2.RouteAlreadySet.selector);
        vault2.setRoute(token, to, bps);
        vm.stopPrank();
        uint256 b0 = btcb.balanceOf(bob);
        uint256 c0 = btcb.balanceOf(carol);
        vm.prank(bob);
        router2.buy(token, 1e18, 0, bob, address(0));
        vault2.claimCreator(token);
        assertEq(btcb.balanceOf(bob) - (b0 - 1e18), 0.0025e18);
        assertEq(btcb.balanceOf(carol) - c0, 0.0075e18);
    }

    function test_vault_onlyHookWrites() public {
        _launch();
        vm.expectRevert(FeeVaultV2.OnlyHook.selector);
        vault2.registerToken(address(1), alice, _b());
        vm.expectRevert(FeeVaultV2.OnlyHook.selector);
        vault2.accrue(token, 1, 1, address(0), 0);
        vm.prank(owner);
        vm.expectRevert(FeeVaultV2.AlreadySet.selector);
        vault2.setHook(address(1));
    }

    // ---------------------------------------------------------------------------------------------
    // Any mix of trades: the price holds its floor and every credited wei can be paid out
    // ---------------------------------------------------------------------------------------------

    function testFuzz_trades_backedAndAboveFloor(uint256 seed) public {
        creatorFeeBps = 150;
        buybackShareBps = 3_000;
        sitterDiscountBps = 5_000;
        antiSniper = true;
        _launch();
        uint160 floor = TickMath.getSqrtPriceAtTick(startTick);
        for (uint256 i; i < 10; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address who = seed % 2 == 0 ? bob : carol;
            address ref = (seed >> 8) % 3 == 0 ? referrer : address(0);
            vm.warp(block.timestamp + (seed >> 16) % 3 days);
            uint256 bal = IERC20(token).balanceOf(who);
            if ((seed >> 40) % 3 != 0 || bal == 0) {
                uint256 amount = bound(seed >> 48, 1e9, 2e18);
                vm.prank(who);
                router2.buy(token, amount, 0, who, ref);
            } else {
                uint256 amount = bound(seed >> 48, 1, bal);
                vm.prank(who);
                router2.sell(token, amount, 0, who, ref);
            }
            assertGe(_sqrtPrice(), floor);
            assertGe(claims(_b()) + btcb.balanceOf(address(vault2)), _owed());
        }
        uint256 owed = _owed();
        uint256 paid;
        if (vault2.creatorClaimable(token) != 0) paid += vault2.claimCreator(token);
        if (vault2.protocolClaimable(_b()) != 0) paid += vault2.claimProtocol(_b());
        if (vault2.referralClaimable(referrer, _b()) != 0) paid += vault2.claimReferral(referrer, _b());
        assertEq(paid, owed);
        assertEq(_owed(), 0);
    }
}
