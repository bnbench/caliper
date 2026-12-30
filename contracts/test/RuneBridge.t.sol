// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./utils/Base.sol";
import {RuneBridge} from "../src/RuneBridge.sol";
import {RuneToken} from "../src/RuneToken.sol";
import {MockERC20} from "./utils/Mocks.sol";

contract RuneBridgeTest is Base {
    address token;
    bytes32 constant PROG = bytes32(uint256(0xabc));
    bytes32 constant TXID = keccak256("btc-tx");

    function setUp() public override {
        super.setUp();
        token = launch(alice, keccak256("s"), 0.01e18); // alice holds tokens
        vm.startPrank(owner);
        bridge.registerCoin(token);
        vm.stopPrank();
        vm.prank(alice);
        RuneToken(token).approve(address(bridge), type(uint256).max);
    }

    function _enable() internal {
        vm.prank(owner);
        bridge.enableRune(token, 840_000, 7);
    }

    function _request(uint256 amount) internal returns (uint64) {
        vm.prank(alice);
        return bridge.bridgeToRune{value: BRIDGE_FEE}(token, amount, PROG);
    }

    function test_register_and_enableOnce() public {
        RuneBridge.Coin memory c = bridge.coins(token);
        assertTrue(c.registered);
        assertFalse(c.enabled);
        assertEq(c.unitScale, 1e12);

        vm.prank(alice);
        vm.expectRevert(RuneBridge.NotEnabled.selector);
        bridge.bridgeToRune{value: BRIDGE_FEE}(token, 1e18, PROG);

        _enable();
        c = bridge.coins(token);
        assertEq(c.runeBlock, 840_000);
        assertEq(c.runeTx, 7);
        vm.prank(owner);
        vm.expectRevert(RuneBridge.AlreadyEnabled.selector);
        bridge.enableRune(token, 1, 1);

        vm.prank(owner);
        vm.expectRevert(RuneBridge.AlreadyRegistered.selector);
        bridge.registerCoin(token);
    }

    function test_onlyOwnerRegisters() public {
        vm.prank(alice);
        vm.expectRevert();
        bridge.registerCoin(address(btcb));
    }

    function test_request_validation() public {
        _enable();
        vm.startPrank(alice);
        vm.expectRevert(RuneBridge.BadAmount.selector);
        bridge.bridgeToRune{value: BRIDGE_FEE}(token, 1e18 + 1, PROG); // not a multiple of unitScale
        vm.expectRevert(RuneBridge.WrongFee.selector);
        bridge.bridgeToRune{value: 0}(token, 1e18, PROG);
        vm.expectRevert(RuneBridge.BadProgram.selector);
        bridge.bridgeToRune{value: BRIDGE_FEE}(token, 1e18, bytes32(0));
        vm.stopPrank();
    }

    function test_requestSent_thenRelease() public {
        _enable();
        uint256 bal0 = RuneToken(token).balanceOf(alice);
        uint64 seq = _request(1000e18);
        assertEq(seq, 0);
        assertEq(feeReceiver.balance, BRIDGE_FEE);
        assertEq(RuneToken(token).balanceOf(address(bridge)), 1000e18);
        RuneBridge.Withdrawal memory w = bridge.withdrawals(token, seq);
        assertEq(w.user, alice);
        assertEq(uint8(w.status), uint8(RuneBridge.Status.Pending));

        // release cannot spend tokens backing Pending requests
        vm.prank(attester);
        vm.expectRevert(RuneBridge.ExceedsBacking.selector);
        bridge.release(token, TXID, 0, 1e18, bob);

        vm.prank(attester);
        bridge.markSent(token, seq, keccak256("payout"));
        assertEq(bridge.runesOutstanding(token), 1000e6);

        vm.prank(attester);
        vm.expectRevert(RuneBridge.NotPending.selector);
        bridge.refund(token, seq);

        vm.prank(attester);
        bridge.release(token, TXID, 0, 400e18, bob);
        assertEq(RuneToken(token).balanceOf(bob), 400e18);
        assertTrue(bridge.released(bridge.receiptKey(token, TXID, 0)));

        // same outpoint twice
        vm.prank(attester);
        vm.expectRevert(RuneBridge.AlreadyReleased.selector);
        bridge.release(token, TXID, 0, 1e18, bob);

        // more than outstanding
        vm.prank(attester);
        vm.expectRevert(RuneBridge.ExceedsBacking.selector);
        bridge.release(token, TXID, 1, 601e18, bob);

        assertEq(RuneToken(token).balanceOf(alice), bal0 - 1000e18);
    }

    function test_refund() public {
        _enable();
        uint256 bal0 = RuneToken(token).balanceOf(alice);
        uint64 seq = _request(5e18);
        vm.prank(bob);
        vm.expectRevert(RuneBridge.OnlyAttester.selector);
        bridge.refund(token, seq);
        vm.prank(attester);
        bridge.refund(token, seq);
        assertEq(RuneToken(token).balanceOf(alice), bal0);
        vm.prank(attester);
        vm.expectRevert(RuneBridge.NotPending.selector);
        bridge.markSent(token, seq, TXID);
    }

    function test_dailyCap_andPause() public {
        _enable();
        uint64 seq = _request(100e18);
        vm.startPrank(owner);
        bridge.setLimits(token, 0, 10e18);
        vm.stopPrank();
        vm.prank(attester);
        bridge.markSent(token, seq, TXID);
        vm.prank(attester);
        bridge.release(token, TXID, 0, 10e18, bob);
        vm.prank(attester);
        vm.expectRevert(RuneBridge.DailyCapExceeded.selector);
        bridge.release(token, TXID, 1, 1e18, bob);
        vm.warp(block.timestamp + 1 days);
        vm.prank(attester);
        bridge.release(token, TXID, 1, 1e18, bob);

        vm.prank(guardian);
        bridge.pause();
        vm.prank(alice);
        vm.expectRevert();
        bridge.bridgeToRune{value: BRIDGE_FEE}(token, 1e18, PROG);
        vm.prank(guardian);
        vm.expectRevert();
        bridge.unpause();
        vm.prank(owner);
        bridge.unpause();
    }

    function test_feeCap() public {
        vm.prank(owner);
        vm.expectRevert(RuneBridge.FeeTooHigh.selector);
        bridge.setFee(0.2 ether, feeReceiver);
    }

    function test_unitScaleFromDecimals() public {
        MockERC20 t8 = new MockERC20("Eight", "E8", 8);
        vm.prank(owner);
        bridge.registerCoin(address(t8));
        assertEq(bridge.coins(address(t8)).unitScale, 100);
    }

    /// Invariant across random flows: bridge balance == pending + sent - released.
    function testFuzz_accounting(uint8[12] memory ops) public {
        _enable();
        uint64 nextSeq;
        uint32 vout;
        for (uint256 i; i < ops.length; ++i) {
            uint8 op = ops[i] % 4;
            if (op == 0) {
                _request(uint256(ops[i] % 50 + 1) * 1e18);
                nextSeq++;
            } else if (nextSeq > 0 && op == 1) {
                vm.prank(attester);
                try bridge.markSent(token, uint64(ops[i]) % nextSeq, TXID) {} catch {}
            } else if (nextSeq > 0 && op == 2) {
                vm.prank(attester);
                try bridge.refund(token, uint64(ops[i]) % nextSeq) {} catch {}
            } else {
                vm.prank(attester);
                try bridge.release(token, TXID, vout++, uint256(ops[i] % 20 + 1) * 1e18, bob) {} catch {}
            }
            (, uint256 sent,, uint256 rel, uint256 pending) = bridge.stats(token);
            assertEq(RuneToken(token).balanceOf(address(bridge)), pending + sent - rel);
        }
    }
}
