/**
 * Function names the general check looks for in a token's code.
 *
 * A contract's entry point compares the first four bytes of a call with the selector of each function it
 * has, so the selectors of its public functions sit in its code as PUSH4 constants. Finding one shows that
 * a function with that name and those argument types exists. It does not show what the function does or
 * who may call it. Not finding any shows only that none of the names listed here is used: a token can do
 * the same thing under another name, or inside its transfer function.
 */
import { keccak256, stringToHex } from "viem";

export type PowerId = "mint" | "pause" | "trading_switch" | "blocklist" | "fee_change" | "limits";

/** Signatures by power. Lists, not a taxonomy: add a name when a real token uses it. */
export const POWER_SIGNATURES: Record<PowerId, readonly string[]> = {
  mint: ["mint(address,uint256)", "mint(uint256)", "mintTo(address,uint256)", "mintTokens(address,uint256)", "issue(uint256)"],
  pause: ["pause()", "unpause()", "setPaused(bool)", "setPause(bool)", "pauseContract()", "unpauseContract()"],
  trading_switch: [
    "enableTrading()",
    "openTrading()",
    "setTradingEnabled(bool)",
    "setTrading(bool)",
    "tradingStatus(bool)",
    "setTradingOpen(bool)",
    "launch()",
    "setSwapEnabled(bool)",
  ],
  blocklist: [
    "blacklist(address)",
    "unBlacklist(address)",
    "addBlacklist(address)",
    "addToBlacklist(address)",
    "addToBlackList(address[])",
    "removeFromBlacklist(address)",
    "setBlacklist(address,bool)",
    "setBlackList(address,bool)",
    "blacklistAddress(address,bool)",
    "setIsBlacklisted(address,bool)",
    "updateBlacklist(address,bool)",
    "blacklistUpdate(address,bool)",
    "isBlacklisted(address)",
    "isBlackListed(address)",
    "addBot(address)",
    "addBots(address[])",
    "setBots(address[])",
    "blockBots(address[])",
    "delBot(address)",
    "isBot(address)",
    "setBot(address,bool)",
    "freeze(address)",
    "freezeAccount(address,bool)",
    "banAddress(address)",
    "blockAddress(address,bool)",
    "addBlackList(address)",
    "destroyBlackFunds(address)",
  ],
  fee_change: [
    "setTaxFeePercent(uint256)",
    "setLiquidityFeePercent(uint256)",
    "setFee(uint256)",
    "setFees(uint256,uint256)",
    "setFees(uint256,uint256,uint256)",
    "setBuyFee(uint256)",
    "setSellFee(uint256)",
    "setBuyFees(uint256,uint256)",
    "setSellFees(uint256,uint256)",
    "setBuyTax(uint256)",
    "setSellTax(uint256)",
    "setTax(uint256)",
    "setTaxes(uint256,uint256)",
    "setTaxFee(uint256)",
    "setMarketingFee(uint256)",
    "updateFees(uint256,uint256)",
    "updateBuyFees(uint256,uint256,uint256)",
    "updateSellFees(uint256,uint256,uint256)",
    "updateBuyFees(uint256,uint256)",
    "updateSellFees(uint256,uint256)",
    "setBuyTaxes(uint256,uint256,uint256)",
    "setSellTaxes(uint256,uint256,uint256)",
    "changeFees(uint256,uint256)",
    "reduceFee(uint256)",
  ],
  limits: [
    "setMaxTxAmount(uint256)",
    "setMaxTxPercent(uint256)",
    "setMaxTx(uint256)",
    "setMaxWalletSize(uint256)",
    "setMaxWallet(uint256)",
    "setMaxWalletPercent(uint256)",
    "updateMaxTxnAmount(uint256)",
    "updateMaxWalletAmount(uint256)",
    "setMaxTransactionAmount(uint256)",
    "setCooldownEnabled(bool)",
    "removeLimits()",
  ],
};

/** Other names the report mentions by themselves. */
export const OTHER_SIGNATURES = {
  owner: ["owner()", "getOwner()"],
  ownership: ["renounceOwnership()", "transferOwnership(address)"],
  roles: ["hasRole(bytes32,address)", "grantRole(bytes32,address)"],
  upgrade: ["upgradeTo(address)", "upgradeToAndCall(address,bytes)"],
} as const;

/** The four-byte selector of a signature, as 8 lowercase hex digits. */
export const selectorOf = (signature: string): string => keccak256(stringToHex(signature)).slice(2, 10);

/**
 * Every four-byte constant pushed by the code (PUSH4), as lowercase hex. The walk skips the data of the
 * other PUSH instructions, so four bytes inside a longer constant are not taken for a selector.
 */
export function pushedSelectors(code: string | null): Set<string> {
  const out = new Set<string>();
  if (!code) return out;
  const hex = code.startsWith("0x") ? code.slice(2).toLowerCase() : code.toLowerCase();
  for (let i = 0; i + 1 < hex.length; ) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    i += 2;
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (n === 4 && i + 8 <= hex.length) out.add(hex.slice(i, i + 8));
      i += n * 2;
    }
  }
  return out;
}

/** The listed signatures whose selector the code pushes, in the order they are listed. */
export function signaturesFound(pushed: Set<string>, signatures: readonly string[]): string[] {
  return signatures.filter((s) => pushed.has(selectorOf(s)));
}
