// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Base} from "../utils/Base.sol";
import {RuneBridge} from "../../src/RuneBridge.sol";

/// @notice Caliper: the unit vectors of the Lean model
///         (proofs/vectors/units.json) run on the REAL RuneBridge. For every vector with 18 token decimals
///         and Rune divisibility 6 (the only pair the bridge registers):
///         - the scale the bridge stores equals the model's;
///         - the bridge accepts an amount exactly when the model calls it valid, and refuses it otherwise;
///         - after the request is marked sent, the bridge's own `runesOutstanding` equals the model's Rune
///           units, its counters equal the model's required backing, and it holds exactly that many coins;
///         - releasing the same amount brings all of it back to zero.
///         This compares the contract with the model on these inputs. It is a test, not a proof.
contract CaliperBridgeUnitsTest is Base {
    string internal constant FILE = "../proofs/vectors/units.json";
    bytes32 internal constant PROG = bytes32(uint256(0xabc));

    address internal token;
    uint256 internal nonce;

    function setUp() public override {
        super.setUp();
        token = launch(alice, keccak256("caliper-units"), 0);
        vm.startPrank(owner);
        bridge.registerCoin(token);
        bridge.enableRune(token, 840_000, 7);
        vm.stopPrank();
        vm.prank(alice);
        IERC20(token).approve(address(bridge), type(uint256).max);
        vm.deal(alice, 1000 ether);
    }

    /// One column of an array of objects: `.<list>[i].<field>` for every i. Numbers written as strings
    /// (anything that may exceed 2^53) and plain numbers both parse.
    function _col(string memory j, string memory list, string memory field) internal view returns (uint256[] memory out) {
        uint256 n;
        while (vm.keyExistsJson(j, string.concat(".", list, "[", vm.toString(n), "]"))) ++n;
        out = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            string memory path = string.concat(".", list, "[", vm.toString(i), "].", field);
            out[i] = vm.parseUint(vm.parseJsonString(j, path));
        }
    }

    function _bools(string memory j, string memory list, string memory field) internal view returns (bool[] memory out) {
        uint256 n;
        while (vm.keyExistsJson(j, string.concat(".", list, "[", vm.toString(n), "]"))) ++n;
        out = new bool[](n);
        for (uint256 i; i < n; ++i) out[i] = vm.parseJsonBool(j, string.concat(".", list, "[", vm.toString(i), "].", field));
    }

    /// Lock `amount`, mark it sent, return the sequence number. The coins come from a cheat, so a vector may
    /// use more than any one holder has.
    function _lockAndSend(uint256 amount) internal returns (uint64 seq) {
        deal(token, alice, amount);
        vm.prank(alice);
        seq = bridge.bridgeToRune{value: BRIDGE_FEE}(token, amount, PROG);
        vm.prank(attester);
        bridge.markSent(token, seq, keccak256(abi.encode("sent", ++nonce)));
    }

    function _releaseAll(uint256 amount) internal {
        vm.prank(attester);
        bridge.release(token, keccak256(abi.encode("back", ++nonce)), 0, amount, alice);
        (, uint256 sent,, uint256 released, uint256 pending) = bridge.stats(token);
        assertEq(sent - released, 0, "outstanding after release");
        assertEq(pending, 0, "pending after release");
        assertEq(IERC20(token).balanceOf(address(bridge)), 0, "bridge balance after release");
        assertEq(bridge.runesOutstanding(token), 0, "runesOutstanding after release");
    }

    function test_scale_matchesModel() public view {
        string memory j = vm.readFile(FILE);
        assertEq(vm.parseJsonString(j, ".schema"), "caliper-units/1", "schema");
        uint256[] memory dec = _col(j, "conversions", "tokenDecimals");
        uint256[] memory div = _col(j, "conversions", "runeDivisibility");
        uint256[] memory scale = _col(j, "conversions", "expect.scale");
        uint256 seen;
        for (uint256 i; i < dec.length; ++i) {
            if (dec[i] != 18 || div[i] != 6) continue;
            assertEq(bridge.coins(token).unitScale, scale[i], "unit scale");
            ++seen;
        }
        assertGt(seen, 0, "no 18/6 conversion vector");
    }

    function test_conversions_onTheBridge() public {
        string memory j = vm.readFile(FILE);
        uint256[] memory dec = _col(j, "conversions", "tokenDecimals");
        uint256[] memory div = _col(j, "conversions", "runeDivisibility");
        uint256[] memory rune = _col(j, "conversions", "runeUnits");
        uint256[] memory want = _col(j, "conversions", "expect.tokenUnits");
        uint256 ran;
        for (uint256 i; i < dec.length; ++i) {
            if (dec[i] != 18 || div[i] != 6 || rune[i] == 0) continue;
            _lockAndSend(want[i]);
            assertEq(bridge.runesOutstanding(token), rune[i], "Rune units for the model's token units");
            _releaseAll(want[i]);
            ++ran;
        }
        assertGt(ran, 0, "no conversion vector ran");
    }

    function test_validAmounts_acceptedAndOthersRefused() public {
        string memory j = vm.readFile(FILE);
        uint256[] memory dec = _col(j, "amounts", "tokenDecimals");
        uint256[] memory amt = _col(j, "amounts", "tokenUnits");
        bool[] memory valid = _bools(j, "amounts", "expect.valid");
        uint256[] memory rune = _col(j, "amounts", "expect.runeUnits");
        uint256 ok;
        uint256 refused;
        for (uint256 i; i < dec.length; ++i) {
            if (dec[i] != 18) continue;
            if (valid[i]) {
                _lockAndSend(amt[i]);
                assertEq(bridge.runesOutstanding(token), rune[i], "Rune units of a valid amount");
                assertEq(bridge.runesOutstanding(token) * bridge.coins(token).unitScale, amt[i], "round trip");
                _releaseAll(amt[i]);
                ++ok;
            } else {
                deal(token, alice, amt[i]);
                vm.prank(alice);
                vm.expectRevert(RuneBridge.BadAmount.selector);
                bridge.bridgeToRune{value: BRIDGE_FEE}(token, amt[i], PROG);
                // the attester cannot release such an amount either
                vm.prank(attester);
                vm.expectRevert(RuneBridge.BadAmount.selector);
                bridge.release(token, keccak256(abi.encode("bad", i)), 0, amt[i], alice);
                ++refused;
            }
        }
        assertGt(ok, 0, "no valid amount ran");
        assertGt(refused, 0, "no invalid amount ran");
    }

    function test_coverage_bridgeHoldsExactlyWhatTheModelRequires() public {
        string memory j = vm.readFile(FILE);
        uint256[] memory dec = _col(j, "coverage", "tokenDecimals");
        uint256[] memory outside = _col(j, "coverage", "expect.outsideRuneUnits");
        uint256[] memory required = _col(j, "coverage", "expect.requiredBacking");
        uint256 ran;
        for (uint256 i; i < dec.length; ++i) {
            if (dec[i] != 18 || required[i] == 0) continue;
            _lockAndSend(required[i]);
            (uint256 locked, uint256 sent, uint256 refunded, uint256 released, uint256 pending) = bridge.stats(token);
            assertEq(bridge.runesOutstanding(token), outside[i], "Rune units outside custody");
            assertEq(sent - released, required[i], "outstanding = required backing");
            assertEq(IERC20(token).balanceOf(address(bridge)), required[i], "the bridge holds exactly the backing");
            assertEq(pending, 0, "pending");
            assertEq(refunded, 0, "refunded");
            assertEq(locked, sent, "locked");
            // a release larger than what was sent is refused: tokens cannot leave without Runes coming back
            uint256 scale = bridge.coins(token).unitScale;
            vm.prank(attester);
            vm.expectRevert(RuneBridge.ExceedsBacking.selector);
            bridge.release(token, keccak256(abi.encode("over", i)), 0, required[i] + scale, alice);
            _releaseAll(required[i]);
            ++ran;
        }
        assertGt(ran, 0, "no coverage vector ran");
    }
}
