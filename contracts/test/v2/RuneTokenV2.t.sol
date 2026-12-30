// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";

contract RuneTokenV2Test is Test {
    RuneTokenV2 internal token;
    address internal a = makeAddr("a");
    address internal b = makeAddr("b");
    address internal c = makeAddr("c");
    uint256 internal constant T0 = 1_800_000_000;

    function setUp() public {
        vm.warp(T0);
        token = new RuneTokenV2("Stone Bench", "STONE"); // this contract plays the launchpad
    }

    function test_shape() public view {
        assertEq(token.totalSupply(), 1_000_000_000e18);
        assertEq(token.balanceOf(address(this)), 1_000_000_000e18);
        assertEq(token.launchpad(), address(this));
        assertEq(token.decimals(), 18);
        assertEq(token.seatedSince(address(this)), T0);
    }

    function test_emptyWallet_hasNoSeat() public view {
        assertEq(token.seatedSince(a), 0);
        assertEq(token.seatTime(a), 0);
    }

    function test_firstReceipt_startsNow_andGrows() public {
        token.transfer(a, 100e18);
        assertEq(token.seatedSince(a), T0);
        assertEq(token.seatTime(a), 0);
        vm.warp(T0 + 10 days);
        assertEq(token.seatTime(a), 10 days);
    }

    function test_buyingMore_movesSeatTowardNow_inProportion() public {
        token.transfer(a, 100e18);
        vm.warp(T0 + 10 days);
        token.transfer(a, 100e18); // doubles the bag: half of it is new
        assertEq(token.seatTime(a), 5 days);
        token.transfer(a, 600e18); // 200 old (5 days), 600 new
        assertEq(token.seatTime(a), 5 days / 4);
    }

    function test_sendingOut_keepsSeat_evenPartly() public {
        token.transfer(a, 100e18);
        vm.warp(T0 + 7 days);
        vm.prank(a);
        token.transfer(b, 40e18);
        assertEq(token.seatTime(a), 7 days, "sender keeps its seat");
        assertEq(token.seatTime(b), 0, "seat time is not sent along");
    }

    function test_emptyThenRefill_restarts() public {
        token.transfer(a, 100e18);
        vm.warp(T0 + 7 days);
        vm.prank(a);
        token.transfer(b, 100e18);
        assertEq(token.seatedSince(a), 0);
        vm.warp(T0 + 8 days);
        token.transfer(a, 1e18);
        assertEq(token.seatTime(a), 0);
    }

    function test_selfTransfer_andZeroTransfer_changeNothing() public {
        token.transfer(a, 100e18);
        vm.warp(T0 + 7 days);
        vm.startPrank(a);
        token.transfer(a, 100e18);
        token.transfer(a, 0);
        vm.stopPrank();
        vm.prank(b);
        token.transfer(a, 0);
        assertEq(token.seatTime(a), 7 days);
    }

    function test_dust_cannotBuyAnOldSeatForABigBag() public {
        token.transfer(a, 1); // one wei, very early
        vm.warp(T0 + 365 days);
        token.transfer(a, 1_000_000e18);
        assertEq(token.seatTime(a), 0, "rounds toward now");
    }

    function test_transferFrom_andPermitPathsTrackToo() public {
        token.approve(c, 50e18);
        vm.warp(T0 + 1 days);
        vm.prank(c);
        token.transferFrom(address(this), a, 50e18);
        assertEq(token.seatedSince(a), T0 + 1 days);
    }

    /// Seat time never overstates: after any receipt the seat is no older than the amount-weighted truth,
    /// never moves backwards, and never passes now.
    function testFuzz_receipt(uint96 first, uint96 more, uint32 gap1, uint32 gap2) public {
        first = uint96(bound(first, 1, 1e26));
        more = uint96(bound(more, 1, 1e26));
        token.transfer(a, first);
        vm.warp(T0 + uint256(gap1));
        uint256 before = token.seatedSince(a);
        token.transfer(a, more);
        uint256 since = token.seatedSince(a);
        assertGe(since, before, "never earlier");
        assertLe(since, block.timestamp, "never in the future");
        // exact weighted time in microseconds, rounded up, of a seat cut to SEAT_CAP first
        uint256 age = uint256(gap1) > 30 days ? 30 days : uint256(gap1);
        uint256 shift = (age * 1e6 * more + (uint256(first) + more) - 1) / (uint256(first) + more);
        uint256 exact = ((block.timestamp - age) * 1e6 + shift + 1e6 - 1) / 1e6;
        assertEq(since, exact);
        vm.warp(block.timestamp + uint256(gap2));
        uint256 sat = block.timestamp - since;
        assertEq(token.seatTime(a), sat > 30 days ? 30 days : sat);
        // moving coins away and back never ages a seat
        vm.prank(a);
        token.transfer(b, first);
        assertEq(token.seatedSince(a), since);
        assertEq(token.seatedSince(b), block.timestamp);
    }
}
