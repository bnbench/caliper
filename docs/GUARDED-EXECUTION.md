# Guarded execution: a design note (not built)

Caliper only reads. This note sketches a possible later step: an opt-in way for a
trader to have limits enforced on chain. Nothing here is deployed, and nothing in the Caliper release
depends on it. No existing contract changes and no funds are redirected.

## What a trader would get

A trader sets a policy once and signs it. A trade that breaks the policy reverts as a whole.

- **Exact minimum received.** Every trade names the least it accepts, in raw units, measured as the
  change of the trader's own balance over the call, not as the pool's reported output. A token that
  delivers less than it reports is caught.
- **Deadline.** Each order carries a time after which it cannot run.
- **Daily accounting.** A cap per coin and in total per UTC day, kept in the guard's own storage and
  raised only by a new signed policy that takes effect after a delay the trader chose.
- **Fee ceiling.** The most the trade may pay in fees, in bps of the amount. The guard reads the
  hook's rate for this trade before swapping (`currentFeeBps`, `sellFeeBps`) and reverts above the
  ceiling. A falling anti-sniper surcharge then cannot cost more than the trader agreed to.
- **Atomic revert.** One transaction: pull, swap, measure, check, pay out. Any failed check reverts
  everything, including the approval pull.

## Two shapes, and what each can promise

| | Guard router | Account policy |
| --- | --- | --- |
| What it is | A new router contract a trader approves instead of the BNBench router | A module of the trader's Bench Account or another smart account |
| Enforces | Limits on trades sent through it | Limits on everything the account does |
| Bypass | The trader's wallet can still call any other router, or the PoolManager through an aggregator, with no limit at all | None while the coins sit in the account; the trader can still withdraw to a plain wallet |
| Honest wording | "Trades made through this route are limited" | "This account's trades are limited" |

A router alone can never give wallet-wide protection: an approval to it restricts nothing else the
wallet signs. The site must say "this route", never "your wallet". Account-wide enforcement needs the
coins to live in an account whose only way to move them runs through the policy.

## Fit with what exists

- **Immutable pools.** Pools and hooks cannot change, and need not. Both shapes are callers of the
  PoolManager like any other router; the hook charges them the same fee.
- **Seat time.** On the second set the hook takes the seller's address only from a router its owner
  listed (`isSitterRouter`). A guard router would have to be listed to pass the discount on, and it
  must name only the address it pulls the coins from. Listing is an owner decision and a trust
  statement: a router that named a wrong seller could give away a discount, nothing more. Until
  listed, sells through the guard pay the full creator rate, and the preview must show that.
  In the account shape the account itself holds the coins, so its own seat counts: the seat starts
  when coins arrive in the account, not when they arrived in the trader's old wallet.
- **Bench Accounts.** They already execute signed orders through a relayer. A policy there is a
  check inside the account's `execute`, signed with the same Bitcoin key; the relayer cannot loosen
  it. This is the natural first home for account-wide limits.
- **Aggregators.** A trade routed by a third party reaches the pool without the guard. The fee is
  still the pool's own (Caliper can show its receipt), but none of the limits apply.
- **Referrals.** The referrer rides in hook data; the guard passes it through unchanged.

## What it cannot do

It cannot stop a creator from handing over a fee right, change a pool's rules, protect coins held
outside the guarded route or account, or protect against a wrong price that is still above the
trader's own minimum. It adds one more contract to trust: it would need its own review, a verified
source, a reference build in `packages/caliper/references.json`, and its own checks in a report
("this trade went through the guard; minimum X, received Y").

## If it is ever built

A new contract and a new deployment, so by the project's rules: verified on BscScan, open source,
reviewed independently, tested on a fork with pinned blocks, on testnet first, and deployed to
mainnet only by a person. Caliper would gain a ruleset for it; no existing report changes.
