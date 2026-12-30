/-
Caliper: the required worked example, checked by the kernel.

A contract-set-2 swap with a fee base of 1,000,000 raw quote units, creator fee 100 bps, protocol fee
25 bps, 40% of the creator's part to the buyback, 30% of the protocol's part to an eligible referrer, no
surcharge, no discount. These are test inputs, not defaults.
-/
import Caliper.Fees

namespace BNBench

/-- The example's split, as the model computes it. -/
def exampleAlloc : Alloc :=
  { protocol := 2500, creator := 6000, buyback := 4000, protocolNet := 1750, referral := 750 }

/-- The same total, with one unit moved from the creator to the buyback. -/
def alteredAlloc : Alloc := { exampleAlloc with creator := 5999, buyback := 4001 }

/-- The same total, with one unit moved from the buyback to the creator. -/
def alteredAllocReverse : Alloc := { exampleAlloc with creator := 6001, buyback := 3999 }

/-- The rate is 125 bps and the fee on 1,000,000 is 12,500. -/
theorem example_fee :
    totalBps 100 0 0 = 125 ∧ feeOf .exactInBuy 1000000 (totalBps 100 0 0) = 12500 := by decide

/-- The whole example: creator 6,000; buyback budget 4,000; BNBench after referral 1,750; referrer 750;
    total charged 12,500. -/
theorem example_allocation :
    settleRatesV2 100 0 4000 0 0 .exactInBuy 1000000 0 false true 3000 =
      { waiverBps := 0, sniperBps := 0, totalBps := 125, fee := 12500, alloc := exampleAlloc } := by
  decide

/-- The example's split meets the recipient specification. -/
theorem example_meets_spec : RecipientSpecV2 12500 125 0 4000 3000 true exampleAlloc := by decide

/-- Both altered splits add up to the same 12,500 as the true one … -/
theorem altered_totals_agree :
    alteredAlloc.protocolNet + alteredAlloc.referral + alteredAlloc.creator + alteredAlloc.buyback = 12500 ∧
      alteredAllocReverse.protocolNet + alteredAllocReverse.referral + alteredAllocReverse.creator
        + alteredAllocReverse.buyback = 12500 := by decide

/-- … and both fail the recipient specification: the total agreeing is not enough. -/
theorem altered_allocation_rejected :
    ¬ RecipientSpecV2 12500 125 0 4000 3000 true alteredAlloc ∧
      ¬ RecipientSpecV2 12500 125 0 4000 3000 true alteredAllocReverse := by decide

/-- Exactly which checks fail for the altered split: the buyback's share and nothing else in the
    specification's list; the creator's credit is wrong by the same unit because it is "the rest". -/
theorem altered_allocation_which_checks :
    IsFloorDiv (12500 * (100 + 0)) (4 * 125) alteredAlloc.protocol ∧
      ¬ IsFloorDiv ((12500 - alteredAlloc.protocol) * 4000) 10000 alteredAlloc.buyback ∧
      alteredAlloc.creator + 1 = exampleAlloc.creator ∧ alteredAlloc.buyback = exampleAlloc.buyback + 1 ∧
      IsFloorDiv (alteredAlloc.protocol * 3000) 10000 alteredAlloc.referral ∧
      alteredAlloc.protocolNet + alteredAlloc.referral = alteredAlloc.protocol := by decide

end BNBench
