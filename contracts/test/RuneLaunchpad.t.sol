// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./utils/Base.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {RuneToken} from "../src/RuneToken.sol";
import {RuneLaunchpad} from "../src/RuneLaunchpad.sol";
import {BNBenchHook} from "../src/BNBenchHook.sol";
import {IRuneLaunchpad} from "../src/interfaces/IRuneLaunchpad.sol";

contract RuneLaunchpadTest is Base {
    using StateLibrary for IPoolManager;

    bytes32 constant SALT = keccak256("launch-1");
    uint256 constant SUPPLY = 1_000_000_000e18;

    function _id(address token) internal view returns (PoolId) {
        return PoolId.wrap(lp.coins(token).poolId);
    }

    function test_createToken_opensLockedPool() public {
        address predicted = lp.predictTokenAddress("Gold Rune", "GOLD", SALT);
        uint256 tBefore = treasury.balance;
        address token = launch(alice, SALT, 0);
        assertEq(token, predicted);
        assertLt(uint160(token), uint160(address(btcb)));
        assertEq(treasury.balance - tBefore, ETCH_FEE);
        assertEq(RuneToken(token).totalSupply(), SUPPLY);
        assertEq(RuneToken(token).launchpad(), address(lp));
        assertTrue(lp.isToken(token));
        assertEq(vault.creatorOf(token), alice);

        IRuneLaunchpad.Coin memory c = lp.coins(token);
        assertEq(c.creator, alice);
        assertEq(c.tickLower, lp.startTick());
        assertEq(c.tickUpper, TickMath.maxUsableTick(200));
        // the whole supply sits in the pool, in range at the starting price from the first block
        (uint160 sqrtP, int24 tick,,) = pm.getSlot0(_id(token));
        assertEq(sqrtP, TickMath.getSqrtPriceAtTick(lp.startTick()));
        assertEq(tick, lp.startTick());
        assertEq(pm.getLiquidity(_id(token)), c.liquidity);
        assertGt(c.liquidity, 0);
        assertGe(RuneToken(token).balanceOf(address(pm)), SUPPLY - 1e12);
        assertLe(RuneToken(token).balanceOf(address(lp)), 1e12); // rounding dust only

        BNBenchHook.PoolConfig memory pc = hook.poolConfig(_id(token));
        assertEq(pc.token, token);
        assertEq(pc.creatorFeeBps, 100);
        assertEq(pc.sniperFeeBps, 0);
    }

    function test_createToken_devBuy_noSurcharge() public {
        antiSniper = true;
        address token = launch(alice, SALT, 0.01e18);
        assertEq(btcb.balanceOf(alice), 100e18 - 0.01e18);
        assertGt(RuneToken(token).balanceOf(alice), 0);
        // the dev buy pays the base 1.25% only: creator 0.0001, protocol 0.000025
        assertEq(vault.creatorClaimable(token), 0.0001e18);
        assertEq(vault.protocolAccrued(), 0.000025e18);
        assertEq(hook.poolConfig(_id(token)).sniperFeeBps, 2_500);
    }

    function test_createToken_rejects() public {
        IRuneLaunchpad.LaunchTicket memory t = ticket(alice, SALT);
        bytes memory sig = sign(t, signerPk);

        vm.prank(bob);
        vm.expectRevert(RuneLaunchpad.NotCreator.selector);
        lp.createToken{value: ETCH_FEE}(t, sig, 0, 0);

        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.WrongEtchFee.selector);
        lp.createToken{value: 0}(t, sig, 0, 0);

        bytes memory badSig = sign(t, 0xB0B);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.InvalidTicket.selector);
        lp.createToken{value: ETCH_FEE}(t, badSig, 0, 0);

        IRuneLaunchpad.LaunchTicket memory hi = ticket(alice, keccak256("hi"));
        hi.creatorFeeBps = 201;
        bytes memory hiSig = sign(hi, signerPk);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.FeeTooHigh.selector);
        lp.createToken{value: ETCH_FEE}(hi, hiSig, 0, 0);

        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.Slippage.selector);
        lp.createToken{value: ETCH_FEE}(t, sig, 0.01e18, type(uint256).max);

        vm.prank(alice);
        lp.createToken{value: ETCH_FEE}(t, sig, 0, 0);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.SaltUsed.selector);
        lp.createToken{value: ETCH_FEE}(t, sig, 0, 0);

        IRuneLaunchpad.LaunchTicket memory late = ticket(alice, keccak256("late"));
        bytes memory lsig = sign(late, signerPk);
        vm.warp(block.timestamp + 11 minutes);
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.TicketExpired.selector);
        lp.createToken{value: ETCH_FEE}(late, lsig, 0, 0);
    }

    /// A coin that would sort above BTCB is refused (the backend never signs such a salt).
    function test_createToken_tokenOrder() public {
        address lowBtcb = address(0x0000000000000000000000000000000000000B7C);
        deployCodeTo("Mocks.sol:MockERC20", abi.encode("BTCB", "BTCB", uint8(18)), lowBtcb);
        address hookAt = address(uint160(0xB0B0) << 144 | hookFlags());
        deployCodeTo("BNBenchHook.sol:BNBenchHook", abi.encode(address(pm), lowBtcb, address(vault), owner), hookAt);
        RuneLaunchpad lp2 = new RuneLaunchpad(owner, lowBtcb, address(pm), hookAt, address(vault), signer, treasury);
        vm.prank(owner);
        BNBenchHook(hookAt).setLaunchpad(address(lp2));
        IRuneLaunchpad.LaunchTicket memory t = ticket(alice, SALT);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, lp2.ticketDigest(t));
        vm.prank(alice);
        vm.expectRevert(RuneLaunchpad.TokenOrder.selector);
        lp2.createToken{value: ETCH_FEE}(t, abi.encodePacked(r, s, v), 0, 0);
    }

    /// Nobody but the launchpad can open a pool on the hook or add liquidity to one.
    function test_hookGuards() public {
        address token = launch(alice, SALT, 0);
        PoolKey memory key = lp.poolKey(token);

        PoolKey memory k2 = key;
        k2.tickSpacing = 60; // same coin, another pool on our hook
        vm.expectRevert();
        pm.initialize(k2, TickMath.getSqrtPriceAtTick(0));

        LiquidityAdder adder = new LiquidityAdder(pm);
        vm.expectRevert();
        adder.add(key);

        vm.expectRevert(BNBenchHook.OnlyLaunchpad.selector);
        hook.registerPool(key, 0, 0, 0, false);
        vm.prank(owner);
        vm.expectRevert(BNBenchHook.AlreadySet.selector);
        hook.setLaunchpad(bob);
        vm.expectRevert(BNBenchHook.OnlyPoolManager.selector);
        hook.unlockCallback(abi.encode(uint256(1)));
    }

    function test_admin() public {
        vm.expectRevert();
        lp.setLaunchParams(-200_000, 1000, 60);
        vm.startPrank(owner);
        vm.expectRevert(RuneLaunchpad.BadParams.selector);
        lp.setLaunchParams(-200_100, 1000, 60); // not a multiple of the spacing
        vm.expectRevert(RuneLaunchpad.BadParams.selector);
        lp.setLaunchParams(-100_000, 1000, 60); // start price too high
        vm.expectRevert(RuneLaunchpad.BadParams.selector);
        lp.setLaunchParams(-200_000, 5001, 60);
        vm.expectRevert(RuneLaunchpad.BadParams.selector);
        lp.setLaunchParams(-200_000, 1000, 3601);
        lp.setLaunchParams(-200_000, 1000, 60);
        vm.stopPrank();
        assertEq(lp.startTick(), -200_000);
        address token = launch(alice, SALT, 0);
        assertEq(lp.coins(token).tickLower, -200_000);
    }
}

contract LiquidityAdder is IUnlockCallback {
    IPoolManager internal immutable pm;

    constructor(IPoolManager pm_) {
        pm = pm_;
    }

    function add(PoolKey memory key) external {
        pm.unlock(abi.encode(key));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        PoolKey memory key = abi.decode(data, (PoolKey));
        pm.modifyLiquidity(key, ModifyLiquidityParams(-1000, 1000, 1e18, bytes32(0)), "");
        return "";
    }
}
