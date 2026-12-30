// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "../utils/Base.sol";
import {MockERC20} from "../utils/Mocks.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {RuneLaunchpadV2} from "../../src/v2/RuneLaunchpadV2.sol";
import {BNBenchHookV2} from "../../src/v2/BNBenchHookV2.sol";
import {BNBenchRouterV2} from "../../src/v2/BNBenchRouterV2.sol";
import {FeeVaultV2} from "../../src/v2/FeeVaultV2.sol";
import {RuneTokenV2} from "../../src/v2/RuneTokenV2.sol";
import {IRuneLaunchpadV2} from "../../src/v2/interfaces/IRuneLaunchpadV2.sol";
import {IPancakeV3SwapRouter} from "../../src/interfaces/IPancake.sol";

contract MockWBNB2 is MockERC20 {
    constructor() MockERC20("Wrapped BNB", "WBNB", 18) {}

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok);
    }
}

/// 1 BTCB = 100 WBNB, both ways, whatever the fee tier.
contract MockPancake2 {
    MockERC20 internal immutable btcb;
    MockWBNB2 internal immutable wbnb;

    constructor(MockERC20 btcb_, MockWBNB2 wbnb_) {
        btcb = btcb_;
        wbnb = wbnb_;
    }

    receive() external payable {}

    function exactInputSingle(IPancakeV3SwapRouter.ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 out)
    {
        IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        if (p.tokenIn == address(wbnb)) {
            out = p.amountIn / 100;
            btcb.mint(p.recipient, out);
        } else {
            out = p.amountIn * 100;
            wbnb.deposit{value: out}();
            wbnb.transfer(p.recipient, out);
        }
        require(out >= p.amountOutMinimum, "min out");
    }
}

/// @dev The first contract set (Base) plus the second one beside it, sharing the PoolManager and BTCB.
abstract contract BaseV2 is Base {
    FeeVaultV2 internal vault2;
    BNBenchHookV2 internal hook2;
    RuneLaunchpadV2 internal lp2;
    BNBenchRouterV2 internal router2;
    MockWBNB2 internal wbnb;
    MockPancake2 internal pancake;

    address internal carol = makeAddr("carol");
    address internal referrer = makeAddr("referrer");

    int24 internal constant TICK_1X = -237_800;
    int24 internal constant TICK_4X = -224_000;
    int24 internal constant TICK_8X = -217_000;
    uint16 internal constant REFERRAL_SHARE = 3_000;

    // ticket defaults, changed by tests before launching
    address internal quoteToken;
    int24 internal startTick = TICK_8X;
    uint16 internal buybackShareBps = 0;
    uint16 internal sitterDiscountBps = 0;

    function hookFlagsV2() internal pure returns (uint160) {
        return Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG
            | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG
            | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;
    }

    function setUp() public virtual override {
        super.setUp();
        quoteToken = address(btcb);
        wbnb = new MockWBNB2();
        pancake = new MockPancake2(btcb, wbnb);
        vm.deal(address(pancake), 1_000_000 ether);

        vault2 = new FeeVaultV2(owner, protocol);
        address hookAt = address(uint160(0xB0B0) << 144 | hookFlagsV2());
        deployCodeTo(
            "BNBenchHookV2.sol:BNBenchHookV2", abi.encode(owner, address(pm), address(vault2), REFERRAL_SHARE), hookAt
        );
        hook2 = BNBenchHookV2(hookAt);
        lp2 = new RuneLaunchpadV2(owner, address(pm), address(hook2), signer, treasury);
        router2 = new BNBenchRouterV2(
            owner, address(lp2), address(pm), address(btcb), address(wbnb), address(pancake), 500
        );
        vm.startPrank(owner);
        vault2.setHook(address(hook2));
        hook2.setLaunchpad(address(lp2), true);
        hook2.setSitterRouter(address(router2), true);
        lp2.setRouter(address(router2), true);
        lp2.setQuote(address(btcb), true, -299_400, -138_200);
        vm.stopPrank();

        btcb.mint(carol, 100e18);
        vm.deal(carol, 100 ether);
        address[3] memory users = [alice, bob, carol];
        for (uint256 i; i < users.length; ++i) {
            vm.startPrank(users[i]);
            btcb.approve(address(lp2), type(uint256).max);
            btcb.approve(address(router2), type(uint256).max);
            btcb.approve(address(router), type(uint256).max);
            vm.stopPrank();
        }
    }

    function ticket2(address creator, bytes32 salt) internal view returns (IRuneLaunchpadV2.LaunchTicket memory t) {
        t = IRuneLaunchpadV2.LaunchTicket({
            creator: creator,
            name: "Stone Bench",
            symbol: "STONE",
            metadataHash: keccak256("ipfs://meta2"),
            salt: salt,
            etchFeeWei: ETCH_FEE,
            deadline: block.timestamp + 10 minutes,
            quote: quoteToken,
            startTick: startTick,
            creatorFeeBps: creatorFeeBps,
            buybackShareBps: buybackShareBps,
            sitterDiscountBps: sitterDiscountBps,
            antiSniper: antiSniper
        });
    }

    function sign2(IRuneLaunchpadV2.LaunchTicket memory t, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, lp2.ticketDigest(t));
        return abi.encodePacked(r, s, v);
    }

    /// @dev A salt whose token address sorts below the ticket's quote token.
    function goodSalt(bytes32 seed) internal view returns (bytes32 salt) {
        for (uint256 i;; ++i) {
            salt = keccak256(abi.encode(seed, i));
            if (uint160(lp2.predictTokenAddress("Stone Bench", "STONE", salt)) < uint160(quoteToken)) return salt;
        }
    }

    function launch2(address creator, bytes32 seed, uint256 devBuy) internal returns (address token) {
        IRuneLaunchpadV2.LaunchTicket memory t = ticket2(creator, goodSalt(seed));
        bytes memory sig = sign2(t, signerPk);
        vm.prank(creator);
        token = lp2.createToken{value: ETCH_FEE}(t, sig, devBuy, 0);
        address[3] memory users = [alice, bob, carol];
        for (uint256 i; i < users.length; ++i) {
            vm.prank(users[i]);
            IERC20(token).approve(address(router2), type(uint256).max);
        }
    }

    function poolId2(address token) internal view returns (PoolId) {
        return PoolId.wrap(lp2.coins(token).poolId);
    }

    /// @dev A coin of the first set, to pair second-set coins with (the role $BNBENCH plays on mainnet),
    ///      with some of it in bob's and carol's hands and its route set on the router.
    function launchQuoteCoin() internal returns (address bench) {
        bench = launch(alice, keccak256("bench-quote"), 0);
        vm.prank(bob);
        router.buy(bench, 1e18, 0, bob);
        vm.prank(carol);
        router.buy(bench, 1e18, 0, carol);
        PoolKey memory key = lp.poolKey(bench);
        vm.startPrank(owner);
        lp2.setQuote(bench, true, -100_000, 100_000);
        router2.setQuoteRoute(bench, key, 0, TickMath.getSqrtPriceAtTick(lp.startTick()));
        vm.stopPrank();
        address[3] memory users = [alice, bob, carol];
        for (uint256 i; i < users.length; ++i) {
            vm.startPrank(users[i]);
            IERC20(bench).approve(address(router2), type(uint256).max);
            IERC20(bench).approve(address(lp2), type(uint256).max);
            IERC20(bench).approve(address(router), type(uint256).max);
            vm.stopPrank();
        }
    }

    function claims(address quote) internal view returns (uint256) {
        return pm.balanceOf(address(hook2), uint256(uint160(quote)));
    }

    function seat(address token, address holder) internal view returns (uint256) {
        return RuneTokenV2(token).seatTime(holder);
    }
}
