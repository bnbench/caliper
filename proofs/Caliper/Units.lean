/-
Caliper: what is proved about Rune units and token units.

Claim T4: converting a Rune amount to token units and back is exact; a token amount converts back
exactly when (and only when) it is a whole number of Rune units; one unit less than a positive required
backing is not covered.
-/
import Caliper.Model

namespace BNBench

/-- The scale is never zero, whatever the decimals. -/
theorem unitScale_pos (tokenDecimals runeDivisibility : Nat) : 0 < unitScale tokenDecimals runeDivisibility :=
  Nat.pow_pos (by decide)

/-- For BNBench coins (18 decimals) and their Runes (divisibility 6): 1 raw Rune unit is
    1,000,000,000,000 raw token units. -/
theorem unitScale_18_6 : unitScale 18 6 = 1000000000000 := by decide

/-- T4. Rune units → token units → Rune units returns the same number, for any positive scale. -/
theorem rune_roundtrip {scale : Nat} (u : Nat) (hs : 0 < scale) :
    toRuneUnits scale (toTokenUnits scale u) = u :=
  Nat.mul_div_cancel u hs

/-- T4. Token units → Rune units → token units returns the same number when the amount is a whole
    number of Rune units (which the bridge requires of every amount it accepts). -/
theorem token_roundtrip {scale w : Nat} (h : scale ∣ w) : toTokenUnits scale (toRuneUnits scale w) = w :=
  Nat.div_mul_cancel h

/-- T4. Conversely, an amount that is not a whole number of Rune units does NOT survive the round trip:
    it loses its remainder. So a fractional bridge unit is always detectable. -/
theorem token_roundtrip_iff {scale : Nat} (w : Nat) (hs : 0 < scale) :
    toTokenUnits scale (toRuneUnits scale w) = w ↔ w % scale = 0 := by
  unfold toTokenUnits toRuneUnits
  have h := Nat.div_add_mod w scale
  have hc : w / scale * scale = scale * (w / scale) := Nat.mul_comm _ _
  have _ := hs
  omega

/-- T4. An amount the bridge accepts (`validBridgeAmount`) converts both ways without loss. -/
theorem valid_amount_exact {scale w : Nat} (h : validBridgeAmount scale w) :
    toTokenUnits scale (toRuneUnits scale w) = w :=
  token_roundtrip (Nat.dvd_of_mod_eq_zero h.2)

/-- T4. The conversion keeps order and differences: distinct Rune amounts give distinct token amounts. -/
theorem toTokenUnits_injective {scale : Nat} (hs : 0 < scale) {u v : Nat}
    (h : toTokenUnits scale u = toTokenUnits scale v) : u = v :=
  Nat.eq_of_mul_eq_mul_right hs h

/-- T4. One unit below a positive required backing is not covered. -/
theorem one_unit_short_uncovered {required : Nat} (h : 0 < required) : ¬ covered (required - 1) required := by
  unfold covered; omega

/-- T4. Exactly the required amount, or anything above it, is covered. -/
theorem covered_iff (balance required : Nat) : covered balance required ↔ required ≤ balance := Iff.rfl

/-- T4. The required backing of `outside` Rune units outside custody, in token units, is covered by a
    balance exactly when the balance, counted in whole Rune units, reaches `outside`. -/
theorem covered_in_rune_units {scale : Nat} (balance outside : Nat) (hs : 0 < scale) :
    covered balance (toTokenUnits scale outside) ↔ outside ≤ toRuneUnits scale balance := by
  unfold covered toTokenUnits toRuneUnits
  exact (Nat.le_div_iff_mul_le hs).symm

/-- T4. A balance is covered exactly when its shortfall is zero; shortfall and excess are never both
    positive; and balance + shortfall = required + excess. -/
theorem shortfall_excess (balance required : Nat) :
    (covered balance required ↔ shortfall balance required = 0) ∧
      (shortfall balance required = 0 ∨ excess balance required = 0) ∧
      balance + shortfall balance required = required + excess balance required := by
  unfold covered shortfall excess; omega

/-- T4. With custody holding no more than was issued, the tokens not needed as backing are exactly
    custody's Runes in token units: `issued×scale − required = custody×scale`. (This is the same
    accounting read the other way round, not a second piece of evidence.) -/
theorem backing_identity (scale : Nat) {issued custody : Nat} (h : custody ≤ issued) :
    toTokenUnits scale issued - requiredBacking scale issued custody = toTokenUnits scale custody := by
  unfold requiredBacking outsideRuneUnits toTokenUnits
  rw [Nat.sub_mul]
  have : custody * scale ≤ issued * scale := Nat.mul_le_mul_right scale h
  omega

/-- T4. The whole supply fits: 10^15 Rune units × 10^12 is the token's total supply, below 2^256. -/
theorem premine_fits :
    toTokenUnits (unitScale 18 6) RUNE_PREMINE = TOTAL_SUPPLY ∧ TOTAL_SUPPLY < 2 ^ 256 := by decide

/-- T4. Any Rune amount up to the premine converts to a token amount below 2^256 (no overflow in
    `units * unitScale`). -/
theorem conversion_fits {u : Nat} (h : u ≤ RUNE_PREMINE) : toTokenUnits (unitScale 18 6) u < 2 ^ 256 := by
  have h1 : toTokenUnits (unitScale 18 6) u ≤ toTokenUnits (unitScale 18 6) RUNE_PREMINE :=
    Nat.mul_le_mul_right _ h
  have h2 := premine_fits
  omega

end BNBench
