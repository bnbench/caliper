// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BNBenchHook} from "../../src/BNBenchHook.sol";
import {RuneLaunchpad} from "../../src/RuneLaunchpad.sol";
import {IRuneLaunchpad} from "../../src/interfaces/IRuneLaunchpad.sol";
import {BNBenchHookV2} from "../../src/v2/BNBenchHookV2.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";
import {MockERC20} from "../utils/Mocks.sol";
import {DataSwapper, RogueLaunchpad} from "../v2/MocksV2.sol";
import {Vm} from "forge-std/Vm.sol";
import {CaliperBase} from "./CaliperBase.sol";

/// @dev Two swaps on one pool in one transaction, as an aggregator or a bot would send them.
contract Twice {
    function run(DataSwapper sw, PoolKey memory key, IERC20 quote, uint256 amount, bytes memory firstHookData)
        external
    {
        quote.transferFrom(msg.sender, address(this), 2 * amount);
        quote.approve(address(sw), 2 * amount);
        sw.swap(key, false, -int256(amount), firstHookData);
        sw.swap(key, false, -int256(amount), "");
    }
}

/// @notice The named contract-level scenarios on the real contracts, with
///         every expected number written out by hand here, not taken from the Lean model or its vectors.
contract CaliperScenariosTest is CaliperBase {
    uint256 internal constant BASE = 1_000_000;
    uint256 internal buyers;

    /// An exact-input buy of `amount` raw BTCB by a fresh wallet through the third-party-style swapper.
    function _buy(bool v2, address token, uint256 amount, address ref) internal returns (Obs memory o) {
        address buyer = address(uint160(0xC0000000 + ++buyers));
        _fund(buyer, token, amount);
        vm.recordLogs();
        _swap(buyer, _key(v2, token), false, -int256(amount), ref == address(0) ? bytes("") : abi.encode(ref));
        o = _observe(vm.getRecordedLogs(), v2, token, address(btcb));
    }

    function _assertSplit(
        Obs memory o,
        uint256 fee,
        uint256 creator,
        uint256 budget,
        uint256 protocolNet,
        uint256 referral,
        string memory what
    ) internal pure {
        assertEq(o.feeMinted, fee, string.concat(what, ": fee"));
        assertEq(o.tradeFee, fee, string.concat(what, ": fee in the Trade event"));
        assertEq(o.creator, creator, string.concat(what, ": creator"));
        assertEq(_budget(o), budget, string.concat(what, ": buyback budget"));
        assertEq(o.protocolNet, protocolNet, string.concat(what, ": protocol after referral"));
        assertEq(o.referral, referral, string.concat(what, ": referrer"));
    }

    /// The hook's own swap asked the PoolManager for exactly `budget`.
    function _expectBuyback(bool v2, address token, uint256 budget) internal {
        vm.expectCall(
            address(pm),
            abi.encodeCall(
                pm.swap,
                (
                    _key(v2, token),
                    SwapParams({
                        zeroForOne: false,
                        amountSpecified: -int256(budget),
                        sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
                    }),
                    ""
                )
            )
        );
    }

    // ---------------------------------------------------------------------------------------------
    // Section 4: the required deterministic example
    // ---------------------------------------------------------------------------------------------

    /// Fee base 1,000,000; creator 100 bps; protocol 25 bps; 40% of the creator's part to the buyback; 30%
    /// of the protocol's part to the referrer; no surcharge, no discount.
    function test_requiredExample_onRealSet2() public {
        address token = _launch2("example", 100, 4000, 0, 0, 0, 0);
        assertEq(hook2.referralShareBps(), 3000);
        (uint256 total, uint256 sniper) = _rates(true, token, true);
        assertEq(total, 125);
        assertEq(sniper, 0);

        _expectBuyback(true, token, 4000);
        Obs memory o = _buy(true, token, BASE, referrer);
        _assertSplit(o, 12_500, 6000, 4000, 1750, 750, "example");
        assertEq(o.referrer, referrer);
        assertEq(o.buybackSpent, 4000, "the whole budget was spent on the coin");
        assertGt(o.buybackGot, 0);
        assertEq(o.creator + _budget(o) + o.protocolNet + o.referral, 12_500, "total charged");

        // the deliberately altered rows of the spec's table share that total and are NOT what happened
        assertEq(uint256(5999) + 4001 + 1750 + 750, 12_500);
        assertTrue(o.creator != 5999 && _budget(o) != 4001, "one unit from the creator to the buyback");
        assertEq(uint256(6001) + 3999 + 1750 + 750, 12_500);
        assertTrue(o.creator != 6001 && _budget(o) != 3999, "one unit from the buyback to the creator");

        // the vault's books agree with its event
        assertEq(vault2.creatorAccrued(token), 6000);
        assertEq(vault2.protocolAccrued(address(btcb)), 1750);
        assertEq(vault2.referralAccrued(referrer, address(btcb)), 750);
    }

    // ---------------------------------------------------------------------------------------------
    // Section 9: fee dial 0%, 40%, 100%, zero creator fee, small amounts
    // ---------------------------------------------------------------------------------------------

    function test_feeDial_0_40_100_andZeroCreatorFee() public {
        // creator 100 bps on 1,000,000: fee 12,500 = protocol 2,500 + creator's part 10,000
        Obs memory o = _buy(true, _launch2("dial0", 100, 0, 0, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, "dial 0%");
        assertEq(o.buybackSwaps, 0, "dial 0%: the hook does not swap");

        o = _buy(true, _launch2("dial40", 100, 4000, 0, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 12_500, 6000, 4000, 2500, 0, "dial 40%");

        o = _buy(true, _launch2("dial100", 100, 10_000, 0, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 12_500, 0, 10_000, 2500, 0, "dial 100%");
        assertEq(o.tradeCreatorFee, 0);

        // no creator fee: the whole fee is the protocol's 25 bps, whatever the dial
        o = _buy(true, _launch2("creator0", 0, 4000, 0, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 2500, 0, 0, 2500, 0, "zero creator fee");
        assertEq(o.buybackSwaps, 0);

        // set 1: a creator pool and a buyback pool
        o = _buy(false, _launch1("v1creator", 100, false, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, "set 1 creator pool");
        o = _buy(false, _launch1("v1buyback", 100, true, 0, 0, 0), BASE, address(0));
        _assertSplit(o, 12_500, 0, 10_000, 2500, 0, "set 1 buyback pool");
        assertEq(o.tradeCreatorFee, 0);
    }

    /// Creator 100 bps, dial 40%, referral 30%, with a referrer: where rounding shows.
    function test_smallAmounts_dust() public {
        address token = _launch2("dust", 100, 4000, 0, 0, 0, 0);
        // 1 unit: fee rounds up to 1; every share of it rounds down to 0; the creator gets the unit
        Obs memory o = _buy(true, token, 1, referrer);
        _assertSplit(o, 1, 1, 0, 0, 0, "1 unit");
        assertEq(o.poolQuote, 0, "nothing is left to swap");
        assertEq(o.referrer, address(0), "a zero referral credits nobody");
        // 41 units: 0.5125 rounds up to 1
        o = _buy(true, token, 41, referrer);
        _assertSplit(o, 1, 1, 0, 0, 0, "41 units");
        // 400 units: fee 5; protocol 1; creator's part 4 -> buyback floor(1.6) = 1, creator 3; referral floor(0.3) = 0
        o = _buy(true, token, 400, referrer);
        _assertSplit(o, 5, 3, 1, 1, 0, "400 units");
        // 8,000 units: fee 100; protocol 20; creator's part 80 -> buyback 32, creator 48; referral 6
        o = _buy(true, token, 8000, referrer);
        _assertSplit(o, 100, 48, 32, 14, 6, "8,000 units");
        // 7,999 units: 99.9875 rounds up to 100: the same split for one unit less paid
        o = _buy(true, token, 7999, referrer);
        _assertSplit(o, 100, 48, 32, 14, 6, "7,999 units");
    }

    // ---------------------------------------------------------------------------------------------
    // Section 9: anti-sniper start, one second before expiry, expiry, after, exempt buy and sell
    // ---------------------------------------------------------------------------------------------

    function _sniperTimeline(bool v2) internal {
        string memory s = v2 ? "set 2" : "set 1";
        // the launch's own buy of 1,000,000: no surcharge, although everybody else pays 25% this second
        vm.recordLogs();
        address token = v2 ? _launch2("sniper", 100, 0, 0, 2500, 300, BASE) : _launch1("sniper", 100, false, 2500, 300, BASE);
        Obs memory o = _observe(vm.getRecordedLogs(), v2, token, address(btcb));
        assertEq(o.swapSender, v2 ? address(lp2) : address(lp), "the launchpad swapped");
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, string.concat(s, " launch buy"));

        // start: 2500 bps on top of 125. Fee 262,500; protocol 2,500 + a quarter of 250,000 = 65,000
        (uint256 total, uint256 sniper) = _rates(v2, token, true);
        assertEq(total, 2625);
        assertEq(sniper, 2500);
        o = _buy(v2, token, BASE, address(0));
        _assertSplit(o, 262_500, 197_500, 0, 65_000, 0, string.concat(s, " at the start"));

        // a sell in the same second pays no surcharge
        (total, sniper) = _rates(v2, token, false);
        assertEq(total, 125);
        assertEq(sniper, 0);
        uint256 held = IERC20(token).balanceOf(alice);
        _fund(alice, token, 0);
        vm.recordLogs();
        _swap(alice, _key(v2, token), true, -int256(held / 2), "");
        o = _observe(vm.getRecordedLogs(), v2, token, address(btcb));
        assertEq(o.feeMinted, (o.poolQuote * 125 + 9999) / 10_000, string.concat(s, " sell: 125 bps, rounded up"));

        // one second before expiry: 2500 * 1 / 300 = 8 bps. Fee 13,300; protocol 13,300 * 108 / 532 = 2,700
        vm.warp(T0 + 299);
        (total, sniper) = _rates(v2, token, true);
        assertEq(total, 133);
        assertEq(sniper, 8);
        o = _buy(v2, token, BASE, address(0));
        _assertSplit(o, 13_300, 10_600, 0, 2700, 0, string.concat(s, " one second before expiry"));

        // expiry, and after
        vm.warp(T0 + 300);
        (total, sniper) = _rates(v2, token, true);
        assertEq(total, 125);
        assertEq(sniper, 0);
        o = _buy(v2, token, BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, string.concat(s, " at expiry"));
        vm.warp(T0 + 301);
        o = _buy(v2, token, BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, string.concat(s, " after expiry"));
        vm.warp(T0 + 30 days);
        o = _buy(v2, token, BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, string.concat(s, " long after"));
    }

    function test_antiSniper_timeline_set1() public {
        _sniperTimeline(false);
    }

    function test_antiSniper_timeline_set2() public {
        _sniperTimeline(true);
    }

    // ---------------------------------------------------------------------------------------------
    // Section 9: seat time 0, 15, 30 and 31 days, additional receipt, untrusted router
    // ---------------------------------------------------------------------------------------------

    /// Sell `tokensIn` of carol's coins through the trusted router; returns the logs' view of it.
    function _routerSell(address token, uint256 tokensIn) internal returns (Obs memory o) {
        vm.recordLogs();
        vm.prank(carol);
        router2.sell(token, tokensIn, 0, carol, address(0));
        o = _observe(vm.getRecordedLogs(), true, token, address(btcb));
        assertEq(o.poolToken, tokensIn, "sold in full");
    }

    function _assertSellRate(Obs memory o, uint256 totalBps, string memory what) internal pure {
        assertEq(o.feeMinted, (o.poolQuote * totalBps + 9999) / 10_000, string.concat(what, ": fee"));
        // the protocol's part is never below 25 bps of what the pool paid, discount or not
        assertGe(o.protocolNet + o.referral, o.poolQuote * 25 / 10_000, string.concat(what, ": protocol floor"));
        assertLe(o.protocolNet + o.referral, o.poolQuote * 25 / 10_000 + 1, string.concat(what, ": protocol cap"));
    }

    /// Creator 200 bps, sitter discount 50%: up to 100 bps of the creator's rate waived after 30 days.
    function test_seatTime_0_15_30_31_days_receipt_untrustedRouter() public {
        address token = _launch2("seat", 200, 0, 5000, 0, 0, 0);
        vm.prank(carol);
        router2.buy(token, 0.05e18, 0, carol, address(0));
        uint256 part = IERC20(token).balanceOf(carol) / 20;
        _fund(carol, token, 0);

        // seat 0 (the block the coins arrived): full 225 bps
        assertEq(hook2.sellFeeBps(_id(true, token), carol, part), 225);
        _assertSellRate(_routerSell(token, part), 225, "seat 0");

        // 15 days: 200 * 50% * 15/30 = 50 bps waived
        vm.warp(T0 + 15 days);
        assertEq(seat(token, carol), 15 days);
        assertEq(hook2.sellFeeBps(_id(true, token), carol, part), 175);
        Obs memory o = _routerSell(token, part);
        _assertSellRate(o, 175, "15 days");

        // 30 days: the whole 100 bps
        vm.warp(T0 + 30 days);
        assertEq(hook2.sellFeeBps(_id(true, token), carol, part), 125);
        _assertSellRate(_routerSell(token, part), 125, "30 days");

        // 31 days: capped, still 100 bps
        vm.warp(T0 + 31 days);
        assertEq(seat(token, carol), 30 days);
        assertEq(hook2.sellFeeBps(_id(true, token), carol, part), 125);
        o = _routerSell(token, part);
        _assertSellRate(o, 125, "31 days");
        // the discount is the creator's alone: creator gets (fee - protocol) at the reduced rate
        assertEq(o.creator, o.feeMinted - (o.protocolNet + o.referral));

        // the same seller, the same second, through a swapper the hook does not trust, naming herself: 225
        vm.recordLogs();
        _swap(carol, _key(true, token), true, -int256(part), abi.encode(address(0), carol));
        o = _observe(vm.getRecordedLogs(), true, token, address(btcb));
        _assertSellRate(o, 225, "untrusted router");

        // an exact-output sell names the quote amount, not the coins: no discount on that path either
        vm.recordLogs();
        _swap(carol, _key(true, token), true, int256(1e15), abi.encode(address(0), carol));
        o = _observe(vm.getRecordedLogs(), true, token, address(btcb));
        assertEq(o.feeMinted, (uint256(1e15) * 225 + (10_000 - 225) - 1) / (10_000 - 225), "exact-out sell: full rate");

        // naming more coins than the wallet holds: no discount
        uint256 bal = IERC20(token).balanceOf(carol);
        assertEq(hook2.sellFeeBps(_id(true, token), carol, bal + 1), 225);

        // an additional receipt as large as what she holds halves the seat: 15 days again, 50 bps waived
        vm.prank(bob);
        router2.buy(token, 5e18, 0, bob, address(0));
        vm.prank(bob);
        IERC20(token).transfer(carol, bal);
        assertEq(seat(token, carol), 15 days);
        assertEq(hook2.sellFeeBps(_id(true, token), carol, part), 175);
        _assertSellRate(_routerSell(token, part), 175, "after a receipt");
        // sending coins out does not move a seat
        assertEq(seat(token, carol), 15 days);
        assertEq(RuneTokenV2(token).seatedSince(carol), T0 + 16 days);
    }

    // ---------------------------------------------------------------------------------------------
    // Section 9: referrer absent, present, historical rate change
    // ---------------------------------------------------------------------------------------------

    function test_referrer_absent_present_rateChange() public {
        address token = _launch2("referral", 100, 0, 0, 0, 0, 0);
        address b = address(btcb);

        Obs memory o = _buy(true, token, BASE, address(0));
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, "no referrer");
        assertEq(o.referrer, address(0));

        o = _buy(true, token, BASE, referrer);
        _assertSplit(o, 12_500, 10_000, 0, 1750, 750, "referrer at 30%");
        assertEq(o.referrer, referrer);
        assertEq(vault2.referralAccrued(referrer, b), 750);

        // the owner raises the share: only later trades use the new rate
        vm.prank(owner);
        hook2.setReferralShare(5000);
        assertEq(vault2.referralAccrued(referrer, b), 750, "the earlier credit keeps the rate of its time");
        o = _buy(true, token, BASE, referrer);
        _assertSplit(o, 12_500, 10_000, 0, 1250, 1250, "referrer at 50%");
        assertEq(vault2.referralAccrued(referrer, b), 2000);

        // share 0: a named referrer earns nothing and is not credited
        vm.prank(owner);
        hook2.setReferralShare(0);
        o = _buy(true, token, BASE, referrer);
        _assertSplit(o, 12_500, 10_000, 0, 2500, 0, "referrer at 0%");
        assertEq(o.referrer, address(0));

        // four trades of 12,500: every unit is counted once
        assertEq(vault2.creatorAccrued(token), 40_000);
        assertEq(vault2.protocolAccrued(b), 2500 + 1750 + 1250 + 2500);
        assertEq(vault2.referralAccrued(referrer, b), 2000);
        assertEq(vault2.creatorAccrued(token) + vault2.protocolAccrued(b) + vault2.referralAccrued(referrer, b), 50_000);
        // and the hook holds exactly that much as fee claims
        assertEq(_claims(true), 50_000);

        // the referral share is capped at 50%
        vm.prank(owner);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        hook2.setReferralShare(5001);
    }

    // ---------------------------------------------------------------------------------------------
    // Section 9: alternate quote token, multiple swaps in one transaction
    // ---------------------------------------------------------------------------------------------

    /// A coin paired with another coin instead of BTCB: the fee, every credit and the buyback's budget are
    /// in that coin, and the BTCB books do not move. The numbers are the worked example's.
    function test_alternateQuoteToken_feeAndCreditsInThatToken() public {
        address bench = launchQuoteCoin();
        int24 btcbTick = startTick;
        quoteToken = bench;
        startTick = -40_000;
        address token = _launch2("alt-quote", 100, 4000, 0, 0, 0, 0);
        quoteToken = address(btcb);
        startTick = btcbTick;
        PoolKey memory key = _key(true, token);
        assertEq(Currency.unwrap(key.currency1), bench, "paired with the other coin");
        uint256 btcbProtocol = vault2.protocolAccrued(address(btcb));
        uint256 btcbClaims = _claims(true);

        vm.prank(bob);
        IERC20(bench).approve(address(sw), type(uint256).max);
        _expectBuyback(true, token, 4000);
        vm.recordLogs();
        _swap(bob, key, false, -int256(BASE), abi.encode(referrer));
        Obs memory o = _observe(vm.getRecordedLogs(), true, token, bench);
        _assertSplit(o, 12_500, 6000, 4000, 1750, 750, "alternate quote");
        assertEq(o.poolQuote, BASE - 12_500);

        assertEq(vault2.creatorAccrued(token), 6000);
        assertEq(vault2.protocolAccrued(bench), 1750);
        assertEq(vault2.referralAccrued(referrer, bench), 750);
        assertEq(pm.balanceOf(address(hook2), uint256(uint160(bench))), 12_500 - o.buybackSpent, "claims in the coin");
        assertEq(vault2.protocolAccrued(address(btcb)), btcbProtocol, "nothing credited in BTCB");
        assertEq(vault2.referralAccrued(referrer, address(btcb)), 0);
        assertEq(_claims(true), btcbClaims, "no BTCB claim");
    }

    /// Two buys of 1,000,000 on one pool in one transaction, the first naming a referrer: two trades, two
    /// fees, two sets of credits, each counted once.
    function test_multipleSwapsInOneTransaction_eachCountedOnce() public {
        address token = _launch2("twice", 100, 0, 0, 0, 0, 0);
        Twice twice = new Twice();
        btcb.mint(bob, 2 * BASE);
        vm.prank(bob);
        btcb.approve(address(twice), 2 * BASE);

        PoolKey memory key = _key(true, token);
        vm.recordLogs();
        vm.prank(bob);
        twice.run(sw, key, IERC20(address(btcb)), BASE, abi.encode(referrer));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 trades;
        uint256 poolSwaps;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hook2) && logs[i].topics[0] == T_TRADE) {
                (bool isBuy,, uint256 quoteAmount, uint256 fee, uint256 creatorFee,) =
                    abi.decode(logs[i].data, (bool, uint256, uint256, uint256, uint256, uint160));
                assertTrue(isBuy);
                assertEq(quoteAmount, BASE, "each trade reports its own amount");
                assertEq(fee, 12_500, "each trade reports its own fee");
                assertEq(creatorFee, 10_000);
                ++trades;
            }
            if (logs[i].emitter == address(pm) && logs[i].topics[0] == T_SWAP) ++poolSwaps;
        }
        assertEq(trades, 2, "two Trade events");
        assertEq(poolSwaps, 2, "two pool swaps, no buyback swap");
        assertEq(vault2.creatorAccrued(token), 20_000);
        assertEq(vault2.protocolAccrued(address(btcb)), 1750 + 2500);
        assertEq(vault2.referralAccrued(referrer, address(btcb)), 750);
        assertEq(_claims(true), 25_000);
    }

    // ---------------------------------------------------------------------------------------------
    // Revert conditions
    // ---------------------------------------------------------------------------------------------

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

    function test_registration_refusesRatesOutsideTheCaps_set1() public {
        PoolKey memory k = lp.poolKey(address(0x1234));
        vm.startPrank(address(lp));
        vm.expectRevert(BNBenchHook.BadFees.selector);
        hook.registerPool(k, 201, 0, 0, false);
        vm.expectRevert(BNBenchHook.BadFees.selector);
        hook.registerPool(k, 100, 5001, 60, false);
        vm.expectRevert(BNBenchHook.BadFees.selector);
        hook.registerPool(k, 100, 100, 3601, false);
        vm.expectRevert(BNBenchHook.BadFees.selector);
        hook.registerPool(k, 100, 100, 0, false);
        // exactly at the caps is accepted
        hook.registerPool(k, 200, 5000, 3600, false);
        vm.stopPrank();

        // and the launchpad refuses a creator fee above the cap before it gets that far
        creatorFeeBps = 201;
        IRuneLaunchpad.LaunchTicket memory t = ticket(alice, _salt1("too-high"));
        bytes memory sig = sign(t, signerPk);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.FeeTooHigh.selector);
        lp.createToken{value: ETCH_FEE}(t, sig, 0, 0);
    }

    function test_registration_refusesRatesOutsideTheCaps_set2() public {
        RogueLaunchpad rogue = new RogueLaunchpad(pm, hook2);
        MockERC20 coin = new MockERC20("Rogue", "RG", 18);
        PoolKey memory k = rogue.key(address(coin), address(btcb));
        vm.prank(owner);
        hook2.setLaunchpad(address(rogue), true);

        BNBenchHookV2.PoolParams memory ok = BNBenchHookV2.PoolParams(200, 10_000, 10_000, 5000, 3600);
        BNBenchHookV2.PoolParams memory p = BNBenchHookV2.PoolParams(201, 10_000, 10_000, 5000, 3600);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = BNBenchHookV2.PoolParams(200, 10_001, 10_000, 5000, 3600);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = BNBenchHookV2.PoolParams(200, 10_000, 10_001, 5000, 3600);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = BNBenchHookV2.PoolParams(200, 10_000, 10_000, 5001, 3600);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = BNBenchHookV2.PoolParams(200, 10_000, 10_000, 5000, 3601);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        p = BNBenchHookV2.PoolParams(200, 10_000, 10_000, 1, 0);
        vm.expectRevert(BNBenchHookV2.BadFees.selector);
        rogue.register(k, p, alice);
        // exactly at the caps is accepted
        rogue.register(k, ok, alice);
    }

    function _partialFill(bool v2) internal {
        address token = v2 ? _launch2("partial", 100, 0, 0, 0, 0, 0) : _launch1("partial", 100, false, 0, 0, 0);
        PoolKey memory key = _key(v2, token);
        _fund(bob, token, 0);
        _swap(bob, key, false, -int256(0.01e18), "");
        bytes4 partialFill = v2 ? BNBenchHookV2.PartialFill.selector : BNBenchHook.PartialFill.selector;

        // an exact-input buy stopped by a price limit before it is filled
        (uint160 price,,,) = _slot0(v2, token);
        vm.prank(bob);
        try sw.swapWithLimit(key, false, -int256(1e18), price + 1, "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, partialFill);
        }
        // an exact-output sell for more BTCB than the pool holds
        vm.prank(bob);
        try sw.swap(key, true, int256(1e18), "") {
            fail();
        } catch (bytes memory err) {
            _assertHookRevert(err, partialFill);
        }
        // the same two swaps within what the pool can do go through
        _swap(bob, key, false, -int256(1e15), "");
        _swap(bob, key, true, int256(1e15), "");
    }

    function _slot0(bool v2, address token) internal view returns (uint160, int24, uint24, uint24) {
        bytes32 slot = keccak256(abi.encodePacked(_id(v2, token), bytes32(uint256(6))));
        bytes32 data = pm.extsload(slot);
        return (uint160(uint256(data)), 0, 0, 0);
    }

    function test_partialFill_reverts_set1() public {
        _partialFill(false);
    }

    function test_partialFill_reverts_set2() public {
        _partialFill(true);
    }
}
