// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";
import {CaliperBase} from "./CaliperBase.sol";

/// @notice Seeded swaps of all four kinds on the real contracts of both sets, written to
///         `test/caliper/out/*.json` in the vectors' own schema with what the contracts DID in place of
///         what the model expects. `lake exe check` in `proofs/` then compares
///         the Lean model with every case. This is the half of the comparison a vector cannot do: on an
///         exact-output buy and an exact-input sell the fee base is the pool's own amount, which the
///         test cannot choose, and a sitter discount depends on the coin's seat bookkeeping.
///         Run: `forge test --match-path 'test/caliper/*'`, then `proofs/scripts/check.sh --with-forge`.
contract CaliperObservedTest is CaliperBase {
    uint256 internal rng = uint256(keccak256("caliper-observed/1"));
    address internal trader = makeAddr("caliper-trader");

    struct PoolCfg {
        bool v2;
        uint16 creator;
        uint16 dial; // set 1: 0 or 10000
        uint16 discount;
        uint16 sniperFee;
        uint32 sniperDur;
    }

    // one pool's running state
    address internal token;
    PoolKey internal key;
    PoolCfg internal cfg;
    uint256 internal elapsed;
    uint256 internal reserve; // quote tokens the pool holds, from its own Swap events
    string internal file;
    uint256 internal written;
    uint256 internal poolNo;

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    /// A random amount of about `10^minExp` to `10^maxExp` raw units, never a round number.
    function _amount(uint256 minExp, uint256 maxExp) internal returns (uint256) {
        uint256 e = minExp + _rand(maxExp - minExp + 1);
        return (1 + _rand(9)) * 10 ** e + _rand(10 ** e);
    }

    function _append(string memory json) internal {
        vm.writeLine(file, written == 0 ? json : string.concat(",", json));
        ++written;
    }

    function _open(PoolCfg memory c) internal {
        cfg = c;
        ++poolNo;
        vm.warp(T0);
        bytes32 seed = keccak256(abi.encode("observed", c.v2, poolNo));
        token = c.v2
            ? _launch2(seed, c.creator, c.dial, c.discount, c.sniperFee, c.sniperDur, 0)
            : _launch1(seed, c.creator, c.dial == 10_000, c.sniperFee, c.sniperDur, 0);
        key = _key(c.v2, token);
        elapsed = 0;
        reserve = 0;
        _fund(trader, token, 1e30);
    }

    function _caseIn(string memory path, uint256 amount, uint256 waiver, bool hasRef)
        internal
        view
        returns (CaseIn memory c)
    {
        c.id = string.concat("observed-", vm.toString(written + 1));
        c.set = cfg.v2 ? 2 : 1;
        c.path = path;
        c.amount = amount;
        c.creatorFeeBps = cfg.creator;
        c.buybackShareBps = cfg.dial;
        c.sniperFeeBps = cfg.sniperFee;
        c.sniperDuration = cfg.sniperDur;
        c.elapsed = elapsed;
        c.exempt = false;
        c.waiverBps = waiver;
        c.hasReferrer = hasRef;
        c.referralShareBps = cfg.v2 ? hook2.referralShareBps() : 0;
    }

    /// One swap of `kind` (0 exact-in buy, 1 exact-out buy, 2 exact-in sell, 3 exact-out sell) through the
    /// third-party-style swapper; returns false when the pool or the wallet could not do it.
    function _step(uint256 kind) internal returns (bool) {
        bool isBuy = kind < 2;
        uint256 held = IERC20(token).balanceOf(trader);
        int256 amountSpecified;
        if (kind == 0) amountSpecified = -int256(_amount(3, 18));
        else if (kind == 1) amountSpecified = int256(_amount(15, 24));
        else if (kind == 2) amountSpecified = -int256(held * (1 + _rand(40)) / 100);
        else amountSpecified = int256(reserve * (1 + _rand(20)) / 100);
        if (amountSpecified == 0) return false;

        bool hasRef = cfg.v2 && _rand(2) == 0;
        // on a sell, also name the seller, as a router the hook trusts would: this swapper is not trusted
        bytes memory hookData;
        if (cfg.v2) {
            if (!isBuy && _rand(2) == 0) hookData = abi.encode(hasRef ? referrer : address(0), trader);
            else if (hasRef) hookData = abi.encode(referrer);
        }
        (uint256 total, uint256 sniper) = _rates(cfg.v2, token, isBuy);

        vm.recordLogs();
        vm.prank(trader);
        try sw.swap(key, !isBuy, amountSpecified, hookData) returns (BalanceDelta) {}
        catch {
            vm.getRecordedLogs();
            return false;
        }
        Obs memory o = _observe(vm.getRecordedLogs(), cfg.v2, token, address(btcb));
        require(o.traded && o.trades == 1 && o.tradeFee == o.feeMinted, "logs");

        uint256 named = _abs(amountSpecified);
        string memory path;
        uint256 base;
        if (kind == 0) {
            (path, base) = ("exactInBuy", named);
            assertEq(o.poolQuote, named - o.feeMinted, "exact-in buy: pool gets the amount less the fee");
        } else if (kind == 1) {
            (path, base) = ("exactOutBuy", o.poolQuote);
            assertEq(o.poolToken, named, "exact-out buy: the coins named");
            assertEq(o.tradeQuote, o.poolQuote + o.feeMinted, "exact-out buy: the fee is on top");
        } else if (kind == 2) {
            (path, base) = ("exactInSell", o.poolQuote);
            assertEq(o.poolToken, named, "exact-in sell: the coins named");
            assertEq(o.tradeQuote, o.poolQuote - o.feeMinted, "exact-in sell: the fee comes off");
        } else {
            (path, base) = ("exactOutSell", named);
            assertEq(o.poolQuote, named + o.feeMinted, "exact-out sell: pool pays the amount plus the fee");
        }
        reserve = isBuy ? reserve + o.poolQuote : reserve - o.poolQuote;
        reserve += o.buybackSpent;
        _append(_caseJson(_caseIn(path, base, 0, hasRef), total, sniper, o));
        return true;
    }

    function _runPool(PoolCfg memory c, uint256 rounds) internal returns (uint256 done) {
        _open(c);
        for (uint256 r; r < rounds; ++r) {
            // seconds matter while a surcharge runs; later, anything
            elapsed += c.sniperFee != 0 && r < rounds / 2 ? _rand(c.sniperDur / 20 + 2) : _rand(5000);
            vm.warp(T0 + elapsed);
            if (c.v2 && _rand(4) == 0) {
                uint16[4] memory shares = [uint16(0), 1500, 3000, 5000];
                uint16 share = shares[_rand(4)];
                vm.prank(owner);
                hook2.setReferralShare(share);
            }
            // two buys first, so there is something to sell and to pay out
            uint256 kind = r < 2 ? r : _rand(4);
            if (_step(kind)) ++done;
        }
    }

    function test_observe_set1() public {
        file = _openFile("observed-set1.json", "caliper-vectors/1");
        PoolCfg[6] memory pools = [
            PoolCfg(false, 100, 0, 0, 0, 0),
            PoolCfg(false, 0, 0, 0, 0, 0),
            PoolCfg(false, 200, 10_000, 0, 0, 0),
            PoolCfg(false, 37, 0, 0, 2500, 300),
            PoolCfg(false, 1, 10_000, 0, 5000, 3600),
            PoolCfg(false, 150, 0, 0, 1, 7)
        ];
        uint256 done;
        for (uint256 i; i < pools.length; ++i) {
            done += _runPool(pools[i], 40);
        }
        _closeFile(file);
        emit log_named_uint("set 1 swaps recorded", done);
        assertGt(done, 150, "too few swaps recorded");
    }

    function test_observe_set2() public {
        file = _openFile("observed-set2.json", "caliper-vectors/1");
        PoolCfg[8] memory pools = [
            PoolCfg(true, 100, 4000, 0, 0, 0),
            PoolCfg(true, 0, 4000, 0, 0, 0),
            PoolCfg(true, 200, 10_000, 0, 0, 0),
            PoolCfg(true, 37, 0, 0, 2500, 300),
            PoolCfg(true, 1, 9999, 0, 5000, 3600),
            PoolCfg(true, 150, 1, 0, 1, 7),
            // discount pools traded through a swapper the hook does not trust: no discount may show
            PoolCfg(true, 200, 2500, 10_000, 0, 0),
            PoolCfg(true, 100, 0, 5000, 2500, 300)
        ];
        uint256 done;
        for (uint256 i; i < pools.length; ++i) {
            done += _runPool(pools[i], 40);
        }
        _closeFile(file);
        emit log_named_uint("set 2 swaps recorded", done);
        assertGt(done, 200, "too few swaps recorded");
    }

    // ---------------------------------------------------------------------------------------------
    // Sitter discounts: sells through the router the hook trusts, at chosen seat times
    // ---------------------------------------------------------------------------------------------

    string internal sitterFile;
    uint256 internal sitterWritten;

    function _appendSitter(bool eligible, uint256 seat, uint256 waiver) internal {
        string memory json = string.concat(
            '{"id":"observed-sitter-',
            vm.toString(sitterWritten + 1),
            '","path":"exactInSell","eligible":',
            _b(eligible),
            ',"creatorFeeBps":',
            vm.toString(cfg.creator),
            ',"sitterDiscountBps":',
            vm.toString(cfg.discount),
            ',"seat":',
            vm.toString(seat),
            ',"expect":{"waiverBps":',
            vm.toString(waiver),
            "}}"
        );
        vm.writeLine(sitterFile, sitterWritten == 0 ? json : string.concat(",", json));
        ++sitterWritten;
    }

    /// The seller's seat as the coin itself reports it, and whether the hook's conditions for a discount
    /// hold (read from the coin, not from the hook).
    function _seat(address seller, uint256 tokensIn) internal view returns (bool eligible, uint256 seat) {
        uint256 since = RuneTokenV2(token).seatedSince(seller);
        if (since != 0 && since < block.timestamp) seat = block.timestamp - since;
        eligible = since != 0 && since < block.timestamp && IERC20(token).balanceOf(seller) >= tokensIn;
    }

    /// Sell `tokensIn` through the trusted router and record the swap and the waiver it got.
    function _sitterSell(uint256 tokensIn, bool hasRef) internal {
        (bool eligible, uint256 seat) = _seat(trader, tokensIn);
        // the rate the hook itself says this seller pays, discount included
        uint256 total = hook2.sellFeeBps(_id(true, token), trader, tokensIn);
        uint256 waiver = uint256(cfg.creator) + 25 - total;
        _appendSitter(eligible, seat, waiver);

        vm.recordLogs();
        vm.prank(trader);
        router2.sell(token, tokensIn, 0, trader, hasRef ? referrer : address(0));
        Obs memory o = _observe(vm.getRecordedLogs(), true, token, address(btcb));
        require(o.traded && o.trades == 1 && o.tradeFee == o.feeMinted, "logs");
        assertEq(o.swapSender, address(router2), "through the trusted router");
        assertEq(o.poolToken, tokensIn, "sold in full");
        _append(_caseJson(_caseIn("exactInSell", o.poolQuote, waiver, hasRef), total, 0, o));
    }

    function _sitterPool(PoolCfg memory c) internal {
        _open(c);
        vm.prank(trader);
        router2.buy(token, 5e18, 0, trader, address(0));
        uint256 part = IERC20(token).balanceOf(trader) / 40;

        // seat 0: sold in the block the coins arrived
        _sitterSell(part, false);
        uint256[9] memory seats =
            [uint256(1), 1 hours, 1 days, 15 days, 30 days - 1, 30 days, 30 days + 1, 31 days, 365 days];
        for (uint256 i; i < seats.length; ++i) {
            elapsed = seats[i];
            vm.warp(T0 + elapsed);
            _sitterSell(part + _rand(part / 3), i % 2 == 0);
        }
        // an additional receipt moves the seat toward now: a buy as large as what is held roughly halves it
        vm.prank(trader);
        router2.buy(token, 3e18, 0, trader, address(0));
        _sitterSell(part, true);
        elapsed += 10 days;
        vm.warp(T0 + elapsed);
        _sitterSell(part + _rand(part), false);

        // the view for a seller naming more coins than the wallet holds, and for an empty wallet: no waiver
        uint256 bal = IERC20(token).balanceOf(trader);
        (bool e1, uint256 s1) = _seat(trader, bal + 1);
        _appendSitter(e1, s1, uint256(cfg.creator) + 25 - hook2.sellFeeBps(_id(true, token), trader, bal + 1));
        (bool e2, uint256 s2) = _seat(bob, 1);
        _appendSitter(e2, s2, uint256(cfg.creator) + 25 - hook2.sellFeeBps(_id(true, token), bob, 1));
        assertFalse(e1, "more than held");
        assertFalse(e2, "empty wallet");

        // the same seller through a swapper the hook does not trust, naming itself: full fee
        (uint256 total,) = _rates(true, token, false);
        vm.recordLogs();
        vm.prank(trader);
        sw.swap(key, true, -int256(part), abi.encode(address(0), trader));
        Obs memory o = _observe(vm.getRecordedLogs(), true, token, address(btcb));
        _append(_caseJson(_caseIn("exactInSell", o.poolQuote, 0, false), total, 0, o));
    }

    function test_observe_sitter() public {
        file = _openFile("observed-sitter-fees.json", "caliper-vectors/1");
        sitterFile = _openFile("observed-sitter.json", "caliper-sitter/1");
        PoolCfg[6] memory pools = [
            PoolCfg(true, 100, 0, 5000, 0, 0),
            PoolCfg(true, 200, 4000, 10_000, 0, 0),
            PoolCfg(true, 37, 10_000, 2500, 0, 0),
            PoolCfg(true, 200, 0, 1, 0, 0),
            PoolCfg(true, 1, 0, 10_000, 0, 0),
            // no discount on this pool, and no creator fee on the next: nothing to waive
            PoolCfg(true, 100, 0, 0, 0, 0)
        ];
        for (uint256 i; i < pools.length; ++i) {
            _sitterPool(pools[i]);
        }
        _sitterPool(PoolCfg(true, 0, 0, 10_000, 0, 0));
        _closeFile(file);
        _closeFile(sitterFile);
        emit log_named_uint("sitter sells recorded", written);
        emit log_named_uint("waivers recorded", sitterWritten);
        assertGt(written, 80, "too few sells recorded");
    }
}
