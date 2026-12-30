// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {RuneLaunchpad} from "../../src/RuneLaunchpad.sol";
import {BNBenchHook} from "../../src/BNBenchHook.sol";
import {BNBenchRouter} from "../../src/BNBenchRouter.sol";
import {FeeVault} from "../../src/FeeVault.sol";
import {RuneBridge} from "../../src/RuneBridge.sol";
import {IRuneLaunchpad} from "../../src/interfaces/IRuneLaunchpad.sol";
import {MockERC20} from "./Mocks.sol";

/// @dev Needs the PoolManager artifact: `forge build --profile v4` (pnpm build/test run it).
abstract contract Base is Test {
    MockERC20 internal btcb;
    IPoolManager internal pm;
    FeeVault internal vault;
    BNBenchHook internal hook;
    RuneLaunchpad internal lp;
    BNBenchRouter internal router;
    RuneBridge internal bridge;

    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    address internal protocol = makeAddr("protocol");
    address internal attester = makeAddr("attester");
    address internal guardian = makeAddr("guardian");
    address internal feeReceiver = makeAddr("feeReceiver");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    uint256 internal signerPk = 0xA11CE;
    address internal signer;

    uint256 internal constant ETCH_FEE = 0.01 ether;
    uint256 internal constant BRIDGE_FEE = 0.002 ether;
    uint16 internal creatorFeeBps = 100;
    bool internal antiSniper = false;
    bool internal buyback = false;

    /// BTCB high in the address space, as coins must sort below it.
    address internal constant BTCB_AT = 0xF000000000000000000000000000000000000b7c;

    function hookFlags() internal pure returns (uint160) {
        return Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG
            | Hooks.AFTER_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;
    }

    function setUp() public virtual {
        signer = vm.addr(signerPk);
        deployCodeTo("Mocks.sol:MockERC20", abi.encode("BTCB", "BTCB", uint8(18)), BTCB_AT);
        btcb = MockERC20(BTCB_AT);
        pm = IPoolManager(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(owner)));
        vault = new FeeVault(owner, address(btcb), protocol);

        address hookAt = address(uint160(0xA0A0) << 144 | hookFlags());
        deployCodeTo("BNBenchHook.sol:BNBenchHook", abi.encode(address(pm), address(btcb), address(vault), owner), hookAt);
        hook = BNBenchHook(hookAt);

        lp = new RuneLaunchpad(owner, address(btcb), address(pm), address(hook), address(vault), signer, treasury);
        router = new BNBenchRouter(owner, address(lp), address(pm), address(0), address(0), 0);
        vm.startPrank(owner);
        hook.setLaunchpad(address(lp));
        vault.setLaunchpad(address(lp));
        vault.setHook(address(hook));
        lp.setRouter(address(router));
        vm.stopPrank();
        bridge = new RuneBridge(owner, attester, guardian, feeReceiver, BRIDGE_FEE);

        for (uint256 i; i < 2; ++i) {
            address u = i == 0 ? alice : bob;
            btcb.mint(u, 100e18);
            vm.deal(u, 100 ether);
            vm.startPrank(u);
            btcb.approve(address(lp), type(uint256).max);
            btcb.approve(address(router), type(uint256).max);
            vm.stopPrank();
        }
    }

    function ticket(address creator, bytes32 salt) internal view returns (IRuneLaunchpad.LaunchTicket memory t) {
        t = IRuneLaunchpad.LaunchTicket({
            creator: creator,
            name: "Gold Rune",
            symbol: "GOLD",
            metadataHash: keccak256("ipfs://meta"),
            salt: salt,
            etchFeeWei: ETCH_FEE,
            deadline: block.timestamp + 10 minutes,
            creatorFeeBps: creatorFeeBps,
            antiSniper: antiSniper,
            buyback: buyback
        });
    }

    function sign(IRuneLaunchpad.LaunchTicket memory t, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, lp.ticketDigest(t));
        return abi.encodePacked(r, s, v);
    }

    function launch(address creator, bytes32 salt, uint256 devBuy) internal returns (address token) {
        IRuneLaunchpad.LaunchTicket memory t = ticket(creator, salt);
        bytes memory sig = sign(t, signerPk);
        vm.prank(creator);
        token = lp.createToken{value: ETCH_FEE}(t, sig, devBuy, 0);
    }
}
