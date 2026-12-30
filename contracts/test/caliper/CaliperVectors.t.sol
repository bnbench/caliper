// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {CaliperBase} from "./CaliperBase.sol";

/// @notice The Lean model's vectors, run on the real contracts.
///         `proofs/vectors/fees.forge.json` holds every exact-input-buy case of `proofs/vectors/fees.json`
///         that a pool can take: there the fee base is the amount the buyer names, so the test controls it
///         to the unit. For each case the test opens a pool with the case's settings (or reuses one),
///         moves the clock, sets the referral share, swaps, and compares what the PoolManager, the hook
///         and the fee vault logged with what the model says, to the unit.
///         A case marked `exempt` is the launch's own first buy: the test launches a coin with that buy.
contract CaliperVectorsTest is CaliperBase {
    string internal constant FILE = "../proofs/vectors/fees.forge.json";

    struct Vecs {
        string[] id;
        uint256[] set;
        uint256[] amount;
        uint256[] creatorFeeBps;
        uint256[] buybackShareBps;
        uint256[] sniperFeeBps;
        uint256[] sniperDuration;
        uint256[] elapsed;
        bool[] exempt;
        bool[] hasReferrer;
        uint256[] referralShareBps;
        uint256[] totalBps;
        uint256[] sniperBps;
        uint256[] fee;
        uint256[] protocol;
        uint256[] creator;
        uint256[] buyback;
        uint256[] protocolNet;
        uint256[] referral;
    }

    mapping(bytes32 config => address token) internal pools;

    function _load() internal view returns (Vecs memory v) {
        string memory j = vm.readFile(FILE);
        assertEq(vm.parseJsonString(j, ".schema"), "caliper-vectors-forge/1", "schema");
        v.id = vm.parseJsonStringArray(j, ".id");
        v.set = vm.parseJsonUintArray(j, ".set");
        v.amount = vm.parseJsonUintArray(j, ".amount");
        v.creatorFeeBps = vm.parseJsonUintArray(j, ".creatorFeeBps");
        v.buybackShareBps = vm.parseJsonUintArray(j, ".buybackShareBps");
        v.sniperFeeBps = vm.parseJsonUintArray(j, ".sniperFeeBps");
        v.sniperDuration = vm.parseJsonUintArray(j, ".sniperDuration");
        v.elapsed = vm.parseJsonUintArray(j, ".elapsed");
        v.exempt = vm.parseJsonBoolArray(j, ".exempt");
        v.hasReferrer = vm.parseJsonBoolArray(j, ".hasReferrer");
        v.referralShareBps = vm.parseJsonUintArray(j, ".referralShareBps");
        v.totalBps = vm.parseJsonUintArray(j, ".totalBps");
        v.sniperBps = vm.parseJsonUintArray(j, ".sniperBps");
        v.fee = vm.parseJsonUintArray(j, ".fee");
        v.protocol = vm.parseJsonUintArray(j, ".protocol");
        v.creator = vm.parseJsonUintArray(j, ".creator");
        v.buyback = vm.parseJsonUintArray(j, ".buyback");
        v.protocolNet = vm.parseJsonUintArray(j, ".protocolNet");
        v.referral = vm.parseJsonUintArray(j, ".referral");
        assertEq(v.id.length, vm.parseJsonUint(j, ".count"), "count");
        assertEq(v.referral.length, v.id.length, "arrays");
    }

    function test_exactInBuy_vectors_set1() public {
        _run(1);
    }

    function test_exactInBuy_vectors_set2() public {
        _run(2);
    }

    function _run(uint256 set) internal {
        Vecs memory v = _load();
        uint256 n;
        uint256 launches;
        for (uint256 i; i < v.id.length; ++i) {
            if (v.set[i] != set) continue;
            if (v.exempt[i]) {
                _launchBuy(v, i);
                ++launches;
            } else {
                _buy(v, i);
            }
            ++n;
        }
        emit log_named_uint("vectors compared with the real contracts", n);
        emit log_named_uint("of which the launch's own buy", launches);
        assertGt(n, 100, "too few vectors ran");
        assertGt(launches, 0, "no launch buy ran");
    }

    function _launchCoin(Vecs memory v, uint256 i, bytes32 seed, uint256 devBuy) internal returns (address) {
        vm.warp(T0);
        if (v.set[i] == 2) {
            return _launch2(
                seed,
                uint16(v.creatorFeeBps[i]),
                uint16(v.buybackShareBps[i]),
                0,
                uint16(v.sniperFeeBps[i]),
                uint32(v.sniperDuration[i]),
                devBuy
            );
        }
        return _launch1(
            seed,
            uint16(v.creatorFeeBps[i]),
            v.buybackShareBps[i] == 10_000,
            uint16(v.sniperFeeBps[i]),
            uint32(v.sniperDuration[i]),
            devBuy
        );
    }

    /// The pool with this case's settings, opened at T0.
    function _pool(Vecs memory v, uint256 i) internal returns (address token) {
        bytes32 config = keccak256(
            abi.encode(v.set[i], v.creatorFeeBps[i], v.buybackShareBps[i], v.sniperFeeBps[i], v.sniperDuration[i])
        );
        token = pools[config];
        if (token == address(0)) {
            token = _launchCoin(v, i, config, 0);
            pools[config] = token;
        }
    }

    /// An ordinary buy naming the quote amount, by a fresh wallet through a third-party-style swapper.
    function _buy(Vecs memory v, uint256 i) internal {
        bool v2 = v.set[i] == 2;
        address token = _pool(v, i);
        vm.warp(T0 + v.elapsed[i]);
        if (v2 && hook2.referralShareBps() != v.referralShareBps[i]) {
            vm.prank(owner);
            hook2.setReferralShare(uint16(v.referralShareBps[i]));
        }
        (uint256 total, uint256 sniper) = _rates(v2, token, true);
        assertEq(total, v.totalBps[i], string.concat(v.id[i], ": totalBps"));
        assertEq(sniper, v.sniperBps[i], string.concat(v.id[i], ": sniperBps"));

        address buyer = address(uint160(0xB0000000 + i));
        _fund(buyer, token, v.amount[i]);
        PoolKey memory key = _key(v2, token);
        if (v.buyback[i] != 0) {
            // the hook's own swap must ask for exactly the budget
            vm.expectCall(
                address(pm),
                abi.encodeCall(
                    pm.swap,
                    (
                        key,
                        SwapParams({
                            zeroForOne: false,
                            amountSpecified: -int256(v.buyback[i]),
                            sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
                        }),
                        ""
                    )
                )
            );
        }
        uint256 claimsBefore = _claims(v2);
        vm.recordLogs();
        _swap(buyer, key, false, -int256(v.amount[i]), v.hasReferrer[i] ? abi.encode(referrer) : bytes(""));
        Obs memory o = _observe(vm.getRecordedLogs(), v2, token, address(btcb));
        assertEq(o.swapSender, address(sw), string.concat(v.id[i], ": swap sender"));
        // what the hook keeps as a claim is the fee less what its buyback spent
        assertEq(_claims(v2) - claimsBefore, v.fee[i] - o.buybackSpent, string.concat(v.id[i], ": hook claim"));
        _compare(v, i, o);
    }

    /// The launch's own first buy: sender is the launchpad, which pays no surcharge.
    function _launchBuy(Vecs memory v, uint256 i) internal {
        assertEq(v.elapsed[i], 0, "a launch buy happens when the pool opens");
        assertFalse(v.hasReferrer[i], "a launch buy names no referrer");
        bool v2 = v.set[i] == 2;
        vm.recordLogs();
        address token = _launchCoin(v, i, keccak256(abi.encode("launch-buy", i)), v.amount[i]);
        Obs memory o = _observe(vm.getRecordedLogs(), v2, token, address(btcb));
        assertEq(o.swapSender, v2 ? address(lp2) : address(lp), string.concat(v.id[i], ": swap sender"));
        // an ordinary buy in the same second would pay the surcharge the launch buy did not
        (, uint256 sniper) = _rates(v2, token, true);
        assertEq(sniper, v.sniperFeeBps[i], string.concat(v.id[i], ": surcharge for everybody else"));
        assertEq(v.sniperBps[i], 0, string.concat(v.id[i], ": model surcharge"));
        _compare(v, i, o);
    }

    function _compare(Vecs memory v, uint256 i, Obs memory o) internal view {
        string memory id = v.id[i];
        assertTrue(o.traded, string.concat(id, ": no swap"));
        assertEq(o.trades, 1, string.concat(id, ": Trade events"));
        assertTrue(o.tradeIsBuy, string.concat(id, ": side"));
        assertEq(o.mints, 1, string.concat(id, ": fee mints"));
        assertEq(o.accruals, 1, string.concat(id, ": Accrued events"));
        // the fee, twice: the PoolManager's mint to the hook and the hook's own event
        assertEq(o.feeMinted, v.fee[i], string.concat(id, ": fee (PoolManager mint)"));
        assertEq(o.tradeFee, v.fee[i], string.concat(id, ": fee (Trade event)"));
        // the buyer paid exactly the amount named; the pool got it less the fee
        assertEq(o.tradeQuote, v.amount[i], string.concat(id, ": paid"));
        assertEq(o.poolQuote, v.amount[i] - v.fee[i], string.concat(id, ": into the pool"));
        // the credits
        assertEq(o.creator, v.creator[i], string.concat(id, ": creator"));
        assertEq(o.tradeCreatorFee, v.creator[i], string.concat(id, ": creator (Trade event)"));
        assertEq(o.protocolNet, v.protocolNet[i], string.concat(id, ": protocol after referral"));
        assertEq(o.referral, v.referral[i], string.concat(id, ": referrer"));
        assertEq(o.protocolNet + o.referral, v.protocol[i], string.concat(id, ": protocol before referral"));
        assertEq(o.referrer, v.referral[i] == 0 ? address(0) : referrer, string.concat(id, ": who is credited"));
        // the buyback budget
        assertEq(_budget(o), v.buyback[i], string.concat(id, ": buyback budget"));
        assertEq(o.buybackSwaps, v.buyback[i] == 0 ? 0 : 1, string.concat(id, ": buyback swaps"));
        assertLe(o.buybackSpent, v.buyback[i], string.concat(id, ": buyback spent"));
        // and nothing is left over
        assertEq(
            o.creator + o.protocolNet + o.referral + _budget(o), v.fee[i], string.concat(id, ": conservation")
        );
    }
}
