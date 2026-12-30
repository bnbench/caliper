// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IProbeRouter {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
    function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 minOut, address[] calldata path, address to, uint256 deadline)
        external
        payable;
    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 minOut,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

/// @title TradeProbe
/// @notice Caliper's general check: what happens to one small buy, one transfer and one sell of a token on
///         a Uniswap-V2-style router. It is never deployed. A node is asked to run `probe` in a read-only
///         call (`eth_call`) with this code laid over an unused address and some native coin laid over its
///         balance, so nothing is sent, signed or changed on chain.
/// @dev    It never reverts: every step is tried, and a failed step is reported with the token's own
///         revert data. It reports amounts only; what they mean (a tax, a blocked sale) is worked out off
///         chain. One trade from one fresh address at one block says nothing about other addresses,
///         other sizes or later blocks.
contract TradeProbe {
    struct Result {
        // the router's own quote for the buy, before anything was traded
        bool quoteOk;
        uint256 buyExpected;
        // buy: native coin in, token out to this contract
        bool buyOk;
        uint256 buyReceived;
        uint256 buyGas;
        bytes buyError;
        // transfer: part of what was bought, to an address that has never held anything
        bool transferOk;
        uint256 transferSent;
        uint256 transferReceived;
        uint256 transferGas;
        bytes transferError;
        // sell: the rest, back to native coin
        bool approveOk;
        bool sellQuoteOk;
        uint256 sellAmount;
        uint256 sellExpected;
        bool sellOk;
        uint256 sellReceived;
        uint256 sellGas;
        bytes sellError;
    }

    /// @dev Where the transfer step sends coins: an address nobody holds a key to.
    address public constant RECIPIENT = address(uint160(uint256(keccak256("caliper.probe.recipient"))));
    uint256 private constant ERROR_BYTES = 132;

    receive() external payable {}

    /// @param router A Uniswap-V2-style router.
    /// @param path   The route of the buy: wrapped native coin first, the token last.
    function probe(address router, address[] calldata path) external payable returns (Result memory r) {
        address token = path[path.length - 1];
        address[] memory back = new address[](path.length);
        for (uint256 i = 0; i < path.length; i++) back[i] = path[path.length - 1 - i];

        try IProbeRouter(router).getAmountsOut(msg.value, path) returns (uint256[] memory q) {
            r.quoteOk = true;
            r.buyExpected = q[q.length - 1];
        } catch {}

        // ---- buy
        uint256 before = _balance(token, address(this));
        uint256 g = gasleft();
        try IProbeRouter(router).swapExactETHForTokensSupportingFeeOnTransferTokens{value: msg.value}(0, path, address(this), block.timestamp) {
            r.buyOk = true;
        } catch (bytes memory e) {
            r.buyError = _trim(e);
        }
        r.buyGas = g - gasleft();
        uint256 held = _balance(token, address(this));
        r.buyReceived = held > before ? held - before : 0;
        if (!r.buyOk || r.buyReceived == 0) return r;

        // ---- transfer a quarter to a fresh address
        r.transferSent = r.buyReceived / 4;
        if (r.transferSent > 0) {
            uint256 had = _balance(token, RECIPIENT);
            g = gasleft();
            (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, RECIPIENT, r.transferSent));
            r.transferGas = g - gasleft();
            r.transferOk = ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))));
            if (!ok) r.transferError = _trim(ret);
            uint256 has = _balance(token, RECIPIENT);
            r.transferReceived = has > had ? has - had : 0;
        }

        // ---- sell what is left
        r.sellAmount = _balance(token, address(this));
        if (r.sellAmount == 0) return r;
        try IProbeRouter(router).getAmountsOut(r.sellAmount, back) returns (uint256[] memory q) {
            r.sellQuoteOk = true;
            r.sellExpected = q[q.length - 1];
        } catch {}
        {
            (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, router, r.sellAmount));
            r.approveOk = ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))));
        }
        uint256 coin = address(this).balance;
        g = gasleft();
        try IProbeRouter(router).swapExactTokensForETHSupportingFeeOnTransferTokens(r.sellAmount, 0, back, address(this), block.timestamp) {
            r.sellOk = true;
        } catch (bytes memory e) {
            r.sellError = _trim(e);
        }
        r.sellGas = g - gasleft();
        r.sellReceived = address(this).balance > coin ? address(this).balance - coin : 0;
    }

    function _balance(address token, address who) private view returns (uint256 b) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (ok && ret.length >= 32) b = abi.decode(ret, (uint256));
    }

    /// @dev Keeps the selector and the first words of a revert: enough for `Error(string)` with a short text.
    function _trim(bytes memory e) private pure returns (bytes memory t) {
        if (e.length <= ERROR_BYTES) return e;
        t = new bytes(ERROR_BYTES);
        for (uint256 i = 0; i < ERROR_BYTES; i++) t[i] = e[i];
    }
}
