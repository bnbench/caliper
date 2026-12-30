/**
 * Fixed rules and remaining powers (what the contracts fix, and what an operator can still change).
 *
 * Each entry says what somebody can still do, who holds that role at the report's block, and what the
 * contract's code stops them doing. `basis: "code"` is used only when the contract at that address equals
 * this repository's reference build; otherwise the entry says what the source would allow but is marked
 * `observed`, because unmatched code may do something else.
 *
 * The texts restate contracts/src (RuneToken*, RuneLaunchpad*, BNBenchHook*, FeeVault*, BNBenchRouter*,
 * RuneBridge). They describe powers, not intentions.
 */
import type { CoinCapture } from "./capture.js";
import type { CodeRole } from "./codematch.js";
import type { Power } from "./types.js";

export function buildPowers(c: CoinCapture, matched: Partial<Record<CodeRole, boolean>>): Power[] {
  const s = c.set;
  const st = c.state;
  const v2 = s.contractSet === 2;
  const basis = (role: CodeRole): Power["basis"] => (matched[role] ? "code" : "observed");
  const out: Power[] = [];
  const fixed = (id: string, role: CodeRole, contract: string, what: string, limit?: string) =>
    out.push({ id, kind: "fixed", role: null, holder: null, what, ...(limit ? { limit } : {}), basis: basis(role), contract });
  const mutable = (id: string, role: CodeRole, contract: string, roleName: string, holder: string | null, what: string, limit?: string) =>
    out.push({ id, kind: "mutable", role: roleName, holder, what, ...(limit ? { limit } : {}), basis: basis(role), contract });

  // ---- nobody can change these
  fixed("fixed.supply", "token", c.token, "The supply is 1,000,000,000 coins, minted once at launch. The token has no owner, no mint or burn function, no blocklist, no pause and no transfer tax.");
  fixed(
    "fixed.pool_terms",
    "hook",
    s.hook,
    v2
      ? "The pool's creator fee, protocol fee, buyback share, sitter discount and anti-sniper settings were written once when the pool was registered. The hook has no function that changes them."
      : "The pool's creator fee, protocol fee, buyback choice and anti-sniper settings were written once when the pool was registered. The hook has no function that changes them.",
  );
  fixed(
    "fixed.price_floor",
    "hook",
    s.hook,
    "No swap may leave the price below the pool's opening price; the hook reverts such a swap.",
    "This is a rule of the pool. It is not a promise that anyone will buy at any price.",
  );
  fixed(
    "fixed.liquidity",
    v2 ? "hook" : "launchpad",
    v2 ? s.hook : s.launchpad,
    v2
      ? "The launch position cannot be removed: the hook reverts every removal of liquidity from its pools, and the launchpad that owns the position has no function to remove it."
      : "The launch position cannot be removed: the launchpad owns it and has no function that removes liquidity, and the hook lets only the launchpad add any.",
    v2 ? undefined : "On the first set this rests on the launchpad's code alone; the hook itself does not refuse a removal.",
  );
  fixed("fixed.rune_link", "bridge", s.bridge, "A coin's Rune can be linked on the bridge once and never changed.");
  fixed(
    "fixed.no_upgrade",
    "token",
    c.token,
    "The token, launchpad, hook, fee vault, router and bridge are plain contracts, not upgradeable proxies: the code at each address is the program itself.",
    "True for each contract whose code matched its reference build; see the code checks.",
  );

  // ---- somebody still holds these
  mutable(
    "launchpad.owner",
    "launchpad",
    s.launchpad,
    "Launchpad owner",
    st.launchpad.owner,
    v2
      ? "Change the ticket signer and the etch treasury, list routers and quote tokens, and set the anti-sniper settings, all for future launches."
      : "Change the ticket signer, the etch treasury and the router, and set the starting price and anti-sniper settings, all for future launches.",
    "Cannot change an existing pool, its fees, its price floor or its liquidity.",
  );
  if (st.launchpad.pendingOwner && BigInt(st.launchpad.pendingOwner) !== 0n) {
    mutable("launchpad.pending_owner", "launchpad", s.launchpad, "Launchpad owner-elect", st.launchpad.pendingOwner, "Accept ownership of the launchpad.", "Has no power until it accepts.");
  }
  mutable("launchpad.ticket_signer", "launchpad", s.launchpad, "Ticket signer", st.launchpad.ticketSigner, "Sign the tickets that new launches need.", "No power over a coin that exists.");
  if (v2) {
    mutable(
      "hook.owner",
      "hook",
      s.hook,
      "Hook owner",
      st.hook.owner,
      "List or delist launchpads, list or delist routers trusted to name a seller for the sitter discount, and set the referrers' share of the protocol's part of each fee.",
      "The referral share is at most 50% of the protocol's part and never touches the creator's part. A listed launchpad can only create new pools under the same rules. The most a wrongly listed router can do is give a sell a sitter discount it had not earned. Existing pools' rates, floor and liquidity cannot be changed.",
    );
  }
  mutable(
    "fee_vault.owner",
    "feeVault",
    s.feeVault,
    "Fee vault owner",
    st.feeVault.owner,
    "Change the address that receives the protocol's part of the fees.",
    "Cannot take or redirect a creator's or a referrer's balance.",
  );
  mutable("fee_vault.protocol_receiver", "feeVault", s.feeVault, "Protocol fee receiver", st.feeVault.protocolReceiver, "Receives the protocol's part of the fees when anyone triggers the claim.");
  const routed = st.feeVault.route && st.feeVault.route.length > 0;
  mutable(
    "creator.fee_right",
    "feeVault",
    s.feeVault,
    "Creator (fee receiver)",
    st.feeVault.creatorOf,
    routed
      ? "Hand the right to this coin's creator fees to another address. The payout route is already set and fixed."
      : "Hand the right to this coin's creator fees to another address, and set a payout route of up to 10 recipients, once.",
    "A route, once set, cannot be changed, and it outlives a handover. The creator has no power over the pool, the supply or other holders' coins.",
  );
  mutable(
    "bridge.owner",
    "bridge",
    s.bridge,
    "Bridge owner",
    st.bridge.owner,
    "Register coins, link a coin's Rune once, replace the attester and the guardian, set the crossing fee and each coin's limits, pause and unpause the bridge.",
    "The crossing fee is at most 0.1 BNB. The owner has no function that moves locked coins; it can, however, appoint the attester who releases them.",
  );
  if (st.bridge.pendingOwner && BigInt(st.bridge.pendingOwner) !== 0n) {
    mutable("bridge.pending_owner", "bridge", s.bridge, "Bridge owner-elect", st.bridge.pendingOwner, "Accept ownership of the bridge.", "Has no power until it accepts.");
  }
  mutable(
    "bridge.attester",
    "bridge",
    s.bridge,
    "Bridge attester",
    st.bridge.attester,
    "Mark a crossing to Bitcoin as sent, refund a pending request to its requester, and release coins for a deposit that arrived on Bitcoin, naming the recipient.",
    "Releases are capped by what was marked sent, and each Bitcoin output can be released once. Whether a deposit really arrived, and whether the Runes were really sent, is the attester's word: the contract cannot check Bitcoin.",
  );
  mutable("bridge.guardian", "bridge", s.bridge, "Bridge guardian", st.bridge.guardian, "Pause the bridge.", "Cannot unpause, and cannot move coins. A pause stops new crossings and releases; refunds of pending requests still work.");
  mutable(
    "router.owner",
    "router",
    s.router,
    "Router owner",
    st.router.owner,
    v2 ? "Set the PancakeSwap pool used for BNB legs and the routes to quote tokens." : "Set the PancakeSwap pool used for BNB legs.",
    "The router holds no funds between transactions and has no special right on the pool, apart from being trusted to name the seller for the sitter discount on the second set. Anyone can trade through another router.",
  );
  return out;
}
