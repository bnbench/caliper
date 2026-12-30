/-
Caliper: the model's numbers fit Solidity's.

The model computes over unbounded naturals; the contracts compute in `uint256` with checked arithmetic
(a product that passes 2^256 reverts) and one unchecked cast, `int128(int256(fee))`. These theorems show
that on the documented input domain no intermediate value reaches 2^256 and the fee fits `int128`, so
on that domain the contracts cannot revert on overflow and compute the same numbers as the model.

Input domain (each bound is enforced by the contracts, or by the PoolManager, as noted):
* `creatorFeeBps ≤ 200`, `sniperFeeBps ≤ 5000`, `sniperDuration ≤ 3600`, `buybackShareBps ≤ 10000`,
  `sitterDiscountBps ≤ 10000`: `registerPool` reverts `BadFees` otherwise;
* `referralShareBps ≤ 5000`: constructor and `setReferralShare` revert `BadFees` otherwise;
* fee base `amount < 2^127`: the PoolManager's balance deltas are `int128`. (For the fee to keep its
  value in the `int128` cast on the two grossed-up paths the base must be below 2^126; any real amount
  is far below both: 2^126 raw units is about 8.5 × 10^19 whole 18-decimal tokens.)
`Math.mulDiv` is full precision (512-bit intermediate), so the fee itself only needs its result to fit.
-/
import Caliper.Fees
import Caliper.Rates

namespace BNBench

theorem mul_lt_two_pow_256 {x y K : Nat} (hx : x < 2 ^ 128) (hy : y ≤ K) (hK : K ≤ 2 ^ 64) :
    x * y < 2 ^ 256 := by
  have h1 : x * y ≤ x * 2 ^ 64 := Nat.mul_le_mul_left x (Nat.le_trans hy hK)
  have h2 : x * 2 ^ 64 < 2 ^ 128 * 2 ^ 64 := Nat.mul_lt_mul_of_pos_right hx (by decide)
  have h3 : (2 : Nat) ^ 128 * 2 ^ 64 ≤ 2 ^ 256 := by decide
  omega

/-- On the paths charged on the amount itself the fee never exceeds the amount. -/
theorem fee_le_amount (amount : Nat) {total : Nat} (ht : total ≤ BPS) :
    mulDivCeil amount total BPS ≤ amount := by
  apply (mulDivCeil_spec amount total (by decide)).2
  exact Nat.mul_le_mul_left amount ht

/-- On the grossed-up paths the fee is at most twice the base (in fact under 110% of it). -/
theorem fee_grossup_le (amount : Nat) {total : Nat} (ht : total ≤ 5225) :
    mulDivCeil amount total (BPS - total) ≤ 2 * amount := by
  apply (mulDivCeil_spec amount total (by simp only [BPS]; omega)).2
  have h : total ≤ 2 * (BPS - total) := by simp only [BPS]; omega
  calc amount * total ≤ amount * (2 * (BPS - total)) := Nat.mul_le_mul_left amount h
    _ = 2 * amount * (BPS - total) := by ac_rfl

/-- `no_overflow_fee`: for a fee base below 2^127 and a rate within the caps, the fee is below 2^128 on
    every path, so `Math.mulDiv`'s result fits `uint256` and cannot revert. -/
theorem no_overflow_fee (path : Path) {amount total : Nat} (ha : amount < 2 ^ 127) (ht : total ≤ 5225) :
    feeOf path amount total < 2 ^ 128 := by
  have h1 := fee_le_amount amount (total := total) (by simp only [BPS]; omega)
  have h2 := fee_grossup_le amount ht
  have h3 : (2 : Nat) ^ 128 = 2 * 2 ^ 127 := by decide
  cases path <;> simp only [feeOf, feeBefore, feeAfter, ite_true, Bool.false_eq_true, ite_false] <;> omega

/-- For a fee base below 2^126 the fee is below 2^127 on every path, so the hooks' unchecked
    `int128(int256(fee))` keeps its value. On the two paths charged on the amount itself, 2^127 is enough. -/
theorem fee_fits_int128 (path : Path) {amount total : Nat} (ha : amount < 2 ^ 126) (ht : total ≤ 5225) :
    feeOf path amount total < 2 ^ 127 := by
  have h1 := fee_le_amount amount (total := total) (by simp only [BPS]; omega)
  have h2 := fee_grossup_le amount ht
  have h3 : (2 : Nat) ^ 127 = 2 * 2 ^ 126 := by decide
  cases path <;> simp only [feeOf, feeBefore, feeAfter, ite_true, Bool.false_eq_true, ite_false] <;> omega

/-- `fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper)` in `_protocolPart` / `_collect`. -/
theorem no_overflow_protocol_product {fee sniper : Nat} (hf : fee < 2 ^ 128) (hs : sniper ≤ 5000) :
    fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper) < 2 ^ 256 :=
  mul_lt_two_pow_256 hf (K := 5100) (by simp only [PROTOCOL_FEE_BPS, SNIPER_PROTOCOL_DIVISOR]; omega)
    (by decide)

/-- `total * SNIPER_PROTOCOL_DIVISOR`, the divisor in `_protocolPart` / `_collect`: small and not zero. -/
theorem no_overflow_total_times_4 {total : Nat} (h0 : 0 < total) (ht : total ≤ 5225) :
    0 < total * SNIPER_PROTOCOL_DIVISOR ∧ total * SNIPER_PROTOCOL_DIVISOR < 2 ^ 256 := by
  have h : (20900 : Nat) < 2 ^ 256 := by decide
  simp only [SNIPER_PROTOCOL_DIVISOR]
  omega

/-- `creatorPart * c.buybackShareBps` in BNBenchHookV2 `_collect`. -/
theorem no_overflow_buyback_product {fee total sniper share : Nat} (hf : fee < 2 ^ 128)
    (hs : share ≤ BPS) : (fee - protocolPart fee total sniper) * share < 2 ^ 256 :=
  mul_lt_two_pow_256 (Nat.lt_of_le_of_lt (Nat.sub_le _ _) hf) hs (by decide)

/-- `protocolAmount * referralShareBps` in BNBenchHookV2 `_collect`. -/
theorem no_overflow_referral_product {fee total sniper refShare : Nat} (hf : fee < 2 ^ 128)
    (ht : PROTOCOL_FEE_BPS + sniper ≤ total) (hr : refShare ≤ MAX_REFERRAL_SHARE_BPS) :
    protocolPart fee total sniper * refShare < 2 ^ 256 :=
  mul_lt_two_pow_256 (Nat.lt_of_le_of_lt (protocolPart_le_fee fee ht) hf) hr (by decide)

/-- `sniperFeeBps * (sniperDuration - elapsed)` in `_feeBps` / `_rates`: at most 18,000,000. The
    subtraction is only reached when `elapsed < sniperDuration`, so it cannot underflow. -/
theorem no_overflow_sniper_product {feeBps dur : Nat} (elapsed : Nat) (hf : feeBps ≤ MAX_SNIPER_FEE_BPS)
    (hd : dur ≤ MAX_SNIPER_DURATION) : feeBps * (dur - elapsed) ≤ 18000000 := by
  have h : dur - elapsed ≤ MAX_SNIPER_DURATION := Nat.le_trans (Nat.sub_le _ _) hd
  exact Nat.mul_le_mul hf h

/-- `creatorFeeBps * sitterDiscountBps * seat` in `_sitterWaiver` (seat already capped at 30 days): at
    most 5,184,000,000,000; and the divisor `BPS * SITTER_FULL_AFTER` is 25,920,000,000. -/
theorem no_overflow_waiver_product {creatorBps discountBps : Nat} (seat : Nat)
    (hc : creatorBps ≤ MAX_CREATOR_FEE_BPS) (hd : discountBps ≤ BPS) :
    creatorBps * discountBps * min seat SITTER_FULL_AFTER ≤ 5184000000000 ∧
      BPS * SITTER_FULL_AFTER = 25920000000 := by
  refine ⟨?_, by decide⟩
  have h : creatorBps * discountBps * min seat SITTER_FULL_AFTER
      ≤ MAX_CREATOR_FEE_BPS * BPS * SITTER_FULL_AFTER :=
    Nat.mul_le_mul (Nat.mul_le_mul hc hd) (Nat.min_le_right _ _)
  have e : MAX_CREATOR_FEE_BPS * BPS * SITTER_FULL_AFTER = 5184000000000 := by decide
  omega

/-- Everything at once, for one swap on contract set 2 inside the input domain: the rate is below 100%,
    the fee is below 2^128, and each plain product in `_collect` is below 2^256. -/
theorem no_overflow_settle (c : PoolCfg) (s : SwapIn)
    (hc : c.creatorFeeBps ≤ MAX_CREATOR_FEE_BPS) (hb : c.buybackShareBps ≤ BPS)
    (hf : c.sniperFeeBps ≤ MAX_SNIPER_FEE_BPS) (hr : s.referralShareBps ≤ MAX_REFERRAL_SHARE_BPS)
    (ha : s.amount < 2 ^ 127) :
    let o := settleV2 c s
    o.totalBps < BPS ∧ o.fee < 2 ^ 128 ∧
      o.fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + o.sniperBps) < 2 ^ 256 ∧
      (o.fee - o.alloc.protocol) * c.buybackShareBps < 2 ^ 256 ∧
      o.alloc.protocol * s.referralShareBps < 2 ^ 256 := by
  intro o
  have ht := total_lt_bps (creatorBps := c.creatorFeeBps) (feeBps := c.sniperFeeBps)
    (sitterApplies s.path s.sitterEligible c.creatorFeeBps c.sitterDiscountBps s.seat)
    c.sniperDuration s.elapsed s.path.isBuy s.exempt hc hf
  have hs := (sniper_bounded c.sniperDuration s.elapsed s.path.isBuy s.exempt hf).2
  have hfee : o.fee < 2 ^ 128 := no_overflow_fee s.path ha ht.1
  exact ⟨ht.2, hfee, no_overflow_protocol_product hfee hs, no_overflow_buyback_product hfee hb,
    no_overflow_referral_product hfee (totalBps_ge _ _ _) hr⟩

end BNBench
