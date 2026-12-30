// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./utils/Base.sol";
import {FeeVault} from "../src/FeeVault.sol";

contract FeeVaultTest is Base {
    address token;
    address carol = makeAddr("carol");

    function setUp() public override {
        super.setUp();
        token = launch(alice, keccak256("s"), 0);
        vm.prank(bob);
        router.buy(token, 0.1e18, 0, bob); // fee 1.25% = 0.00125: creator 0.001, protocol 0.00025
    }

    function test_claimCreator_andProtocol() public {
        uint256 a0 = btcb.balanceOf(alice);
        vm.prank(carol); // anyone may trigger; funds go to the creator
        vault.claimCreator(token);
        assertEq(btcb.balanceOf(alice) - a0, 0.001e18);
        vm.expectRevert(FeeVault.NothingToClaim.selector);
        vault.claimCreator(token);

        vault.claimProtocol();
        assertEq(btcb.balanceOf(protocol), 0.00025e18);
    }

    function test_setCreator() public {
        vm.expectRevert(FeeVault.OnlyCreator.selector);
        vault.setCreator(token, carol);
        vm.prank(alice);
        vault.setCreator(token, carol);
        vault.claimCreator(token);
        assertEq(btcb.balanceOf(carol), 0.001e18);
    }

    function test_route() public {
        address[] memory r = new address[](2);
        uint16[] memory b = new uint16[](2);
        r[0] = carol;
        r[1] = bob;
        b[0] = 7_000;
        b[1] = 3_000;
        vm.prank(bob);
        vm.expectRevert(FeeVault.OnlyCreator.selector);
        vault.setRoute(token, r, b);
        vm.prank(alice);
        vault.setRoute(token, r, b);
        vm.prank(alice);
        vm.expectRevert(FeeVault.RouteAlreadySet.selector);
        vault.setRoute(token, r, b);

        uint256 bob0 = btcb.balanceOf(bob);
        vault.claimCreator(token);
        assertEq(btcb.balanceOf(carol), 0.0007e18);
        assertEq(btcb.balanceOf(bob) - bob0, 0.0003e18);
    }

    function test_route_mustSumTo10000() public {
        address[] memory r = new address[](1);
        uint16[] memory b = new uint16[](1);
        r[0] = carol;
        b[0] = 9_999;
        vm.prank(alice);
        vm.expectRevert(FeeVault.BadRoute.selector);
        vault.setRoute(token, r, b);
    }

    function test_onlyHookAccrues_wiringOnce() public {
        vm.expectRevert(FeeVault.OnlyHook.selector);
        vault.accrue(token, 1, 1);
        vm.expectRevert(FeeVault.OnlyLaunchpad.selector);
        vault.registerToken(carol, carol);
        vm.startPrank(owner);
        vm.expectRevert(FeeVault.AlreadySet.selector);
        vault.setLaunchpad(carol);
        vm.expectRevert(FeeVault.AlreadySet.selector);
        vault.setHook(carol);
        vm.stopPrank();
    }

    function test_claimFlushesHookClaims() public {
        // fees sit as the hook's PoolManager claims until a claim pulls them in
        assertEq(btcb.balanceOf(address(vault)), 0);
        vault.claimCreator(token);
        assertEq(btcb.balanceOf(address(vault)), 0.00025e18);
        assertEq(hook.flush(), 0);
    }
}
