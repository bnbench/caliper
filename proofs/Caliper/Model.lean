/-
Caliper: the executable model of the fee rules.

Each definition mirrors one piece of the deployed Solidity; the doc comment names the file and function.
Contract set 1 = contracts/src/BNBenchHook.sol, contract set 2 = contracts/src/v2/BNBenchHookV2.sol.
The model works on plain numbers: which swap it is, which pool, who the sender is and what time it is
are inputs. It does not model the Uniswap v4 PoolManager, tokens, or the EVM.
-/
import Caliper.Basic

namespace BNBench

/-- `BPS` in both hooks. -/
def BPS : Nat := 10000
/-- `PROTOCOL_FEE_BPS` in both hooks. -/
def PROTOCOL_FEE_BPS : Nat := 25
/-- `SNIPER_PROTOCOL_DIVISOR` in both hooks: the protocol gets a quarter of the surcharge. -/
def SNIPER_PROTOCOL_DIVISOR : Nat := 4
/-- `MAX_CREATOR_FEE_BPS` in both hooks (checked in `registerPool`). -/
def MAX_CREATOR_FEE_BPS : Nat := 200
/-- `MAX_SNIPER_FEE_BPS` in both hooks (checked in `registerPool`). -/
def MAX_SNIPER_FEE_BPS : Nat := 5000
/-- `MAX_SNIPER_DURATION` in both hooks: 1 hour, in seconds. -/
def MAX_SNIPER_DURATION : Nat := 3600
/-- `MAX_REFERRAL_SHARE_BPS` in BNBenchHookV2 (checked in the constructor and `setReferralShare`). -/
def MAX_REFERRAL_SHARE_BPS : Nat := 5000
/-- `SITTER_FULL_AFTER` in BNBenchHookV2: 30 days, in seconds. -/
def SITTER_FULL_AFTER : Nat := 2592000

/-- The four kinds of swap. The pool is coin (currency0) / quote token (currency1); a buy is
    `!zeroForOne`, exact input is `amountSpecified < 0`. -/
inductive Path where
  /-- Buy naming the quote amount paid. Fee taken in `beforeSwap` on the named amount. -/
  | exactInBuy
  /-- Buy naming the coins received. Fee taken in `afterSwap` on what the pool took. -/
  | exactOutBuy
  /-- Sell naming the coins sold. Fee taken in `afterSwap` on what the pool paid. -/
  | exactInSell
  /-- Sell naming the quote amount received. Fee taken in `beforeSwap` on the named amount. -/
  | exactOutSell
  deriving DecidableEq, Repr, Inhabited

def Path.isBuy : Path → Bool
  | .exactInBuy | .exactOutBuy => true
  | .exactInSell | .exactOutSell => false

/-- Anti-sniper surcharge in bps.
    BNBenchHook `_feeBps` and BNBenchHookV2 `_rates`:
    `if (isBuy && c.sniperFeeBps != 0 && sender != launchpad) { elapsed = block.timestamp - c.launchedAt;
       if (elapsed < c.sniperDuration) sniper = sniperFeeBps * (sniperDuration - elapsed) / sniperDuration; }`
    `exempt` is `sender == launchpad` (the launch's own first buy). -/
def sniperBps (feeBps dur elapsed : Nat) (isBuy exempt : Bool) : Nat :=
  if isBuy = true ∧ feeBps ≠ 0 ∧ exempt = false ∧ elapsed < dur then feeBps * (dur - elapsed) / dur else 0

/-- Bps of the creator's rate waived for a seller with `seat` seconds of seat time.
    BNBenchHookV2 `_sitterWaiver`:
    `if (seat > SITTER_FULL_AFTER) seat = SITTER_FULL_AFTER;
     return creatorFeeBps * sitterDiscountBps * seat / (BPS * SITTER_FULL_AFTER);`
    Whether the seller qualifies at all is `sitterApplies` below. -/
def sitterWaiver (creatorBps discountBps seat : Nat) : Nat :=
  creatorBps * discountBps * min seat SITTER_FULL_AFTER / (BPS * SITTER_FULL_AFTER)

/-- The waiver a swap gets. BNBenchHookV2 `_rates` + `_afterFee` + `_seller` + `_sitterWaiver`:
    only an exact-input sell (`_afterFee` with `!isBuy`), and only when `eligible`: the swap came through a
    router the owner listed, its hookData is two words naming the seller, the coin's `seatedSince(seller)`
    could be read and is non-zero and in the past, and the seller's wallet holds at least the coins sold.
    Also `c.sitterDiscountBps != 0 && creator != 0`, which the formula already gives as zero. -/
def sitterApplies (path : Path) (eligible : Bool) (creatorBps discountBps seat : Nat) : Nat :=
  if path = Path.exactInSell ∧ eligible = true then sitterWaiver creatorBps discountBps seat else 0

/-- Total fee rate of a swap in bps.
    BNBenchHookV2 `_rates`: `creator -= waiver; r.total = creator + PROTOCOL_FEE_BPS; r.total += r.sniper`.
    BNBenchHook `_feeBps` is the same with no waiver. -/
def totalBps (creatorBps waiverBps sniper : Nat) : Nat :=
  creatorBps - waiverBps + PROTOCOL_FEE_BPS + sniper

/-- Fee when the quote token is the specified side (`beforeSwap` in both hooks):
    `exactInput ? Math.mulDiv(amount, total, BPS, Ceil) : Math.mulDiv(amount, total, BPS - total, Ceil)`.
    Exact input here is a buy naming what it pays; exact output is a sell naming what it receives. -/
def feeBefore (amount total : Nat) (exactInput : Bool) : Nat :=
  if exactInput then mulDivCeil amount total BPS else mulDivCeil amount total (BPS - total)

/-- Fee when the quote token is the unspecified side (`_afterFee` in both hooks):
    `isBuy ? Math.mulDiv(quoteAmount, total, BPS - total, Ceil) : Math.mulDiv(quoteAmount, total, BPS, Ceil)`.
    `quoteAmount` is the pool's own quote-token delta, before the hook's fee. -/
def feeAfter (quoteAmount total : Nat) (isBuy : Bool) : Nat :=
  if isBuy then mulDivCeil quoteAmount total (BPS - total) else mulDivCeil quoteAmount total BPS

/-- The fee of a swap by kind. `amount` is the fee base: the named quote amount on the two "before"
    paths, the pool's quote delta on the two "after" paths. -/
def feeOf (path : Path) (amount total : Nat) : Nat :=
  match path with
  | .exactInBuy => feeBefore amount total true
  | .exactOutSell => feeBefore amount total false
  | .exactOutBuy => feeAfter amount total true
  | .exactInSell => feeAfter amount total false

/-- Where one fee goes, in raw quote-token units. -/
structure Alloc where
  /-- The protocol's part before the referrer's share: `protocolAmount` in `_collect`. -/
  protocol : Nat
  /-- Credited to the creator in the fee vault. -/
  creator : Nat
  /-- Budget the hook spends buying the coin back in the same swap. -/
  buyback : Nat
  /-- Credited to the protocol in the fee vault: `protocolAmount - referralAmount`. -/
  protocolNet : Nat
  /-- Credited to the referrer in the fee vault. -/
  referral : Nat
  deriving DecidableEq, Repr

/-- The protocol's part of a fee. BNBenchHook `_protocolPart`, and the same expression in
    BNBenchHookV2 `_collect`:
    `fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper) / (total * SNIPER_PROTOCOL_DIVISOR)`. -/
def protocolPart (fee total sniper : Nat) : Nat :=
  fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper) / (total * SNIPER_PROTOCOL_DIVISOR)

/-- BNBenchHookV2 `_collect`:
    `protocolAmount = fee * (PROTOCOL_FEE_BPS*4 + r.sniper) / (r.total*4);
     creatorPart = fee - protocolAmount;
     buybackAmount = creatorPart * c.buybackShareBps / BPS;
     creatorAmount = creatorPart - buybackAmount;
     referralAmount = referrer == address(0) ? 0 : protocolAmount * referralShareBps / BPS;
     feeVault.accrue(token, creatorAmount, protocolAmount - referralAmount, referrer, referralAmount);` -/
def allocateV2 (fee total sniper buybackShareBps referralShareBps : Nat) (hasReferrer : Bool) : Alloc :=
  let protocol := protocolPart fee total sniper
  let creatorPart := fee - protocol
  let buyback := creatorPart * buybackShareBps / BPS
  let referral := if hasReferrer then protocol * referralShareBps / BPS else 0
  { protocol := protocol
    creator := creatorPart - buyback
    buyback := buyback
    protocolNet := protocol - referral
    referral := referral }

/-- BNBenchHook `_collect`:
    `protocolAmount = _protocolPart(fee, total, sniper);
     if (c.buyback) { _buybackBtcb = fee - protocolAmount; feeVault.accrue(token, 0, protocolAmount); }
     else { feeVault.accrue(token, fee - protocolAmount, protocolAmount); }` -/
def allocateV1 (fee total sniper : Nat) (buyback : Bool) : Alloc :=
  let protocol := protocolPart fee total sniper
  { protocol := protocol
    creator := if buyback then 0 else fee - protocol
    buyback := if buyback then fee - protocol else 0
    protocolNet := protocol
    referral := 0 }

/-- What a pool fixes at launch (`PoolConfig` in the hooks). On contract set 1 `buybackShareBps` is 0 or
    10000 (the `buyback` flag) and `sitterDiscountBps` is 0. -/
structure PoolCfg where
  creatorFeeBps : Nat
  buybackShareBps : Nat
  sitterDiscountBps : Nat
  sniperFeeBps : Nat
  sniperDuration : Nat
  deriving DecidableEq, Repr

/-- One swap, as the hook sees it. -/
structure SwapIn where
  path : Path
  /-- The fee base in raw quote-token units (see `feeOf`). -/
  amount : Nat
  /-- `block.timestamp - launchedAt`, seconds. -/
  elapsed : Nat
  /-- `sender == launchpad`. -/
  exempt : Bool
  /-- See `sitterApplies`. -/
  sitterEligible : Bool
  /-- `block.timestamp - seatedSince(seller)`, seconds. -/
  seat : Nat
  /-- The swap's hookData names a non-zero referrer. -/
  hasReferrer : Bool
  /-- `referralShareBps` on the hook at the time of the swap. -/
  referralShareBps : Nat
  deriving DecidableEq, Repr

/-- Everything the hook decides for one swap. -/
structure Outcome where
  waiverBps : Nat
  sniperBps : Nat
  totalBps : Nat
  fee : Nat
  alloc : Alloc
  deriving DecidableEq, Repr

/-- A swap on contract set 2, from the rates down to the split, given the waiver in bps. -/
def settleRatesV2 (creatorFeeBps waiverBps buybackShareBps sniperFeeBps sniperDuration : Nat)
    (path : Path) (amount elapsed : Nat) (exempt hasReferrer : Bool) (referralShareBps : Nat) : Outcome :=
  let sniper := sniperBps sniperFeeBps sniperDuration elapsed path.isBuy exempt
  let total := totalBps creatorFeeBps waiverBps sniper
  let fee := feeOf path amount total
  { waiverBps := waiverBps
    sniperBps := sniper
    totalBps := total
    fee := fee
    alloc := allocateV2 fee total sniper buybackShareBps referralShareBps hasReferrer }

/-- A swap on contract set 2 (BNBenchHookV2 `beforeSwap` / `afterSwap`). -/
def settleV2 (c : PoolCfg) (s : SwapIn) : Outcome :=
  settleRatesV2 c.creatorFeeBps
    (sitterApplies s.path s.sitterEligible c.creatorFeeBps c.sitterDiscountBps s.seat)
    c.buybackShareBps c.sniperFeeBps c.sniperDuration s.path s.amount s.elapsed s.exempt s.hasReferrer
    s.referralShareBps

/-- A swap on contract set 1 (BNBenchHook `beforeSwap` / `afterSwap`). No waiver, no referrer. -/
def settleV1 (creatorFeeBps sniperFeeBps sniperDuration : Nat) (buyback : Bool)
    (path : Path) (amount elapsed : Nat) (exempt : Bool) : Outcome :=
  let sniper := sniperBps sniperFeeBps sniperDuration elapsed path.isBuy exempt
  let total := totalBps creatorFeeBps 0 sniper
  let fee := feeOf path amount total
  { waiverBps := 0
    sniperBps := sniper
    totalBps := total
    fee := fee
    alloc := allocateV1 fee total sniper buyback }

/-! ### The bridge's units (contracts/src/RuneBridge.sol, contracts/src/lib/Constants.sol) -/

/-- `c.unitScale = 10 ** (dec - 6)` in `RuneBridge.registerCoin`; `Constants.UNIT_SCALE` for 18 and 6. -/
def unitScale (tokenDecimals runeDivisibility : Nat) : Nat := 10 ^ (tokenDecimals - runeDivisibility)

/-- Raw token units for `u` raw Rune units. -/
def toTokenUnits (scale u : Nat) : Nat := u * scale

/-- Raw Rune units for `w` raw token units: `(s.sent - s.released) / scale` in `runesOutstanding`. -/
def toRuneUnits (scale w : Nat) : Nat := w / scale

/-- An amount the bridge accepts: `amount == 0 || amount % c.unitScale != 0` reverts `BadAmount`. -/
def validBridgeAmount (scale w : Nat) : Prop := w ≠ 0 ∧ w % scale = 0

instance (scale w : Nat) : Decidable (validBridgeAmount scale w) :=
  inferInstanceAs (Decidable (w ≠ 0 ∧ w % scale = 0))

/-- The bridge holds at least what it must. -/
def covered (balance required : Nat) : Prop := required ≤ balance

instance (balance required : Nat) : Decidable (covered balance required) :=
  inferInstanceAs (Decidable (required ≤ balance))

/-- Rune units outside custody: issued minus what custody holds. -/
def outsideRuneUnits (issued custody : Nat) : Nat := issued - custody

/-- Token units the bridge must hold for the Runes outside custody. -/
def requiredBacking (scale issued custody : Nat) : Nat := toTokenUnits scale (outsideRuneUnits issued custody)

/-- Token units missing from the bridge (0 when covered). -/
def shortfall (balance required : Nat) : Nat := required - balance

/-- Token units in the bridge beyond what it must hold (0 when short). -/
def excess (balance required : Nat) : Nat := balance - required

/-- `Constants.TOTAL_SUPPLY`. -/
def TOTAL_SUPPLY : Nat := 1000000000 * 10 ^ 18
/-- `Constants.RUNE_PREMINE`. -/
def RUNE_PREMINE : Nat := 10 ^ 15

end BNBench
