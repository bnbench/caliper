// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {TradeProbe} from "../../src/caliper/TradeProbe.sol";

/// A token whose transfers lose `taxBps` (burned), and which can refuse to be pulled or to be sold.
contract ProbeToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public immutable taxBps;
    address public blockedSpender; // a spender whose transferFrom always reverts: nobody can sell through it
    bool public blockPlainTransfers;

    constructor(uint256 taxBps_) {
        taxBps = taxBps_;
        balanceOf[msg.sender] = 1e30;
    }

    function setBlockedSpender(address s) external {
        blockedSpender = s;
    }

    function setBlockPlainTransfers(bool b) external {
        blockPlainTransfers = b;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        // the stock holder (the router here) may always pay out, as a pool does
        if (blockPlainTransfers && balanceOf[msg.sender] < 1e29) revert("transfers are off");
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address from, address to, uint256 a) external returns (bool) {
        require(msg.sender != blockedSpender, "selling is not allowed");
        allowance[from][msg.sender] -= a;
        _move(from, to, a);
        return true;
    }

    function _move(address from, address to, uint256 a) private {
        balanceOf[from] -= a;
        balanceOf[to] += a - (a * taxBps) / 10_000;
    }
}

/// A router with a fixed price (1 native coin = 1000 tokens) and "fee on transfer" behaviour: a sale pays
/// for the tokens that actually arrived.
contract ProbeRouter {
    uint256 public constant RATE = 1000;
    mapping(address => bool) public listed;

    receive() external payable {}

    function list(address token) external {
        listed[token] = true;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory out) {
        out = new uint256[](path.length);
        out[0] = amountIn;
        if (listed[path[path.length - 1]]) out[path.length - 1] = amountIn * RATE; // a buy
        else if (listed[path[0]]) out[path.length - 1] = amountIn / RATE; // a sale
        else revert("no pool");
    }

    function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256, address[] calldata path, address to, uint256) external payable {
        address token = path[path.length - 1];
        require(listed[token], "no pool");
        ProbeToken(token).transfer(to, msg.value * RATE);
    }

    function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256, address[] calldata path, address to, uint256) external {
        ProbeToken token = ProbeToken(path[0]);
        require(listed[address(token)], "no pool");
        uint256 had = token.balanceOf(address(this));
        token.transferFrom(msg.sender, address(this), amountIn);
        (bool ok,) = to.call{value: (token.balanceOf(address(this)) - had) / RATE}("");
        require(ok, "pay failed");
    }
}

/// @notice The general check's probe on tokens whose behaviour is known exactly: the amounts it reports
///         are the amounts the token really moved, a blocked sale is reported and not reverted, and a
///         token with no pool is reported as "no quote, no buy".
contract CaliperProbeTest is Test {
    TradeProbe probe;
    ProbeRouter router;
    address constant WRAPPED = address(0xBEEF);
    uint256 constant PAY = 0.01 ether;

    function setUp() public {
        probe = new TradeProbe();
        router = new ProbeRouter();
        vm.deal(address(router), 100 ether);
    }

    function _list(uint256 taxBps) private returns (ProbeToken t) {
        t = new ProbeToken(taxBps);
        t.transfer(address(router), 1e29 + 1e28);
        router.list(address(t));
    }

    function _run(ProbeToken t) private returns (TradeProbe.Result memory) {
        address[] memory path = new address[](2);
        path[0] = WRAPPED;
        path[1] = address(t);
        return probe.probe{value: PAY}(address(router), path);
    }

    function test_plain_token_moves_exact_amounts() public {
        TradeProbe.Result memory r = _run(_list(0));
        assertTrue(r.quoteOk && r.buyOk && r.transferOk && r.approveOk && r.sellQuoteOk && r.sellOk);
        assertEq(r.buyExpected, PAY * 1000);
        assertEq(r.buyReceived, r.buyExpected);
        assertEq(r.transferSent, r.buyReceived / 4);
        assertEq(r.transferReceived, r.transferSent);
        assertEq(r.sellAmount, r.buyReceived - r.transferSent);
        assertEq(r.sellReceived, r.sellExpected);
        assertEq(r.sellExpected, r.sellAmount / 1000);
    }

    function test_taxed_token_reports_what_arrived() public {
        // 7% lost on every transfer: on the way in, between wallets and on the way out
        TradeProbe.Result memory r = _run(_list(700));
        assertTrue(r.buyOk && r.transferOk && r.sellOk);
        assertEq(r.buyReceived, (r.buyExpected * 9300) / 10_000);
        assertEq(r.transferReceived, r.transferSent - (r.transferSent * 700) / 10_000);
        assertEq(r.sellReceived, (r.sellAmount - (r.sellAmount * 700) / 10_000) / 1000);
        assertLt(r.sellReceived, r.sellExpected);
    }

    function test_blocked_sale_is_reported_not_reverted() public {
        ProbeToken t = _list(0);
        t.setBlockedSpender(address(router));
        TradeProbe.Result memory r = _run(t);
        assertTrue(r.buyOk && r.transferOk && r.approveOk);
        assertFalse(r.sellOk);
        assertEq(r.sellReceived, 0);
        // Error(string) "selling is not allowed"
        assertEq(bytes4(r.sellError), bytes4(0x08c379a0));
    }

    function test_blocked_transfer_is_reported() public {
        ProbeToken t = _list(0);
        t.setBlockPlainTransfers(true);
        TradeProbe.Result memory r = _run(t);
        assertTrue(r.buyOk);
        assertFalse(r.transferOk);
        assertEq(r.transferReceived, 0);
        assertEq(bytes4(r.transferError), bytes4(0x08c379a0));
        // the sale is still tried, with everything that was bought
        assertEq(r.sellAmount, r.buyReceived);
        assertTrue(r.sellOk);
    }

    function test_no_pool_reports_no_quote_and_no_buy() public {
        ProbeToken t = new ProbeToken(0);
        TradeProbe.Result memory r = _run(t);
        assertFalse(r.quoteOk);
        assertFalse(r.buyOk);
        assertEq(r.buyReceived, 0);
        assertEq(bytes4(r.buyError), bytes4(0x08c379a0));
        assertEq(r.sellAmount, 0);
    }

    function testFuzz_tax_is_reported_to_the_unit(uint16 taxBps, uint64 pay) public {
        taxBps = uint16(bound(taxBps, 0, 9_000));
        pay = uint64(bound(pay, 1e12, 1 ether));
        ProbeToken t = _list(taxBps);
        address[] memory path = new address[](2);
        path[0] = WRAPPED;
        path[1] = address(t);
        TradeProbe.Result memory r = probe.probe{value: pay}(address(router), path);
        uint256 full = uint256(pay) * 1000;
        assertEq(r.buyExpected, full);
        assertEq(r.buyReceived, full - (full * taxBps) / 10_000);
    }
}
