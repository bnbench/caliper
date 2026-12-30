/-
Caliper: integer division, as the contracts do it.

Everything here is over `Nat` (unbounded naturals). Solidity works in `uint256`; the theorems in
`Widths.lean` show that, on the documented input domains, no value in the model reaches 2^256, so the
unbounded model and the 256-bit arithmetic agree there.
-/

namespace BNBench

/-- Floor of `a * b / d`: Solidity's `a * b / d`, and OpenZeppelin `Math.mulDiv(a, b, d)`. -/
def mulDivFloor (a b d : Nat) : Nat := a * b / d

/-- OpenZeppelin `Math.mulDiv(a, b, d, Math.Rounding.Ceil)`:
    `mulDiv(a, b, d) + (mulmod(a, b, d) > 0 ? 1 : 0)`. -/
def mulDivCeil (a b d : Nat) : Nat := a * b / d + (if a * b % d = 0 then 0 else 1)

/-- Independent specification of a floor division: `q` is the one number with `q*d ≤ n < (q+1)*d`. -/
def IsFloorDiv (n d q : Nat) : Prop := q * d ≤ n ∧ n < (q + 1) * d

/-- Independent specification of a ceiling division: `f` is the least number with `n ≤ f*d`. -/
def IsCeilDiv (n d f : Nat) : Prop := n ≤ f * d ∧ ∀ g, n ≤ g * d → f ≤ g

theorem floor_spec (n : Nat) {d : Nat} (hd : 0 < d) : IsFloorDiv n d (n / d) := by
  have h := Nat.div_add_mod n d
  have hm := Nat.mod_lt n hd
  have hc : n / d * d = d * (n / d) := Nat.mul_comm _ _
  refine ⟨by omega, ?_⟩
  rw [Nat.add_mul, Nat.one_mul]
  omega

/-- The floor specification pins the value: nothing else satisfies it. -/
theorem floor_unique {n d q : Nat} (h : IsFloorDiv n d q) : q = n / d := by
  have hd : 0 < d := by
    rcases Nat.eq_zero_or_pos d with h0 | h0
    · have := h.2; rw [h0, Nat.mul_zero] at this; omega
    · exact h0
  have h1 : q ≤ n / d := (Nat.le_div_iff_mul_le hd).mpr h.1
  have h2 : n / d < q + 1 := (Nat.div_lt_iff_lt_mul hd).mpr h.2
  omega

theorem mulDivFloor_spec (a b : Nat) {d : Nat} (hd : 0 < d) : IsFloorDiv (a * b) d (mulDivFloor a b d) :=
  floor_spec (a * b) hd

/-- `Math.mulDiv(…, Ceil)` returns the least `f` with `a*b ≤ f*d`. -/
theorem mulDivCeil_spec (a b : Nat) {d : Nat} (hd : 0 < d) : IsCeilDiv (a * b) d (mulDivCeil a b d) := by
  unfold mulDivCeil IsCeilDiv
  generalize a * b = n
  have h := Nat.div_add_mod n d
  have hm := Nat.mod_lt n hd
  have hc : n / d * d = d * (n / d) := Nat.mul_comm _ _
  by_cases hz : n % d = 0
  · simp only [hz, ite_true, Nat.add_zero]
    refine ⟨by omega, ?_⟩
    intro g hg
    exact Nat.div_le_of_le_mul (by rw [Nat.mul_comm]; exact hg)
  · simp only [hz, ite_false]
    refine ⟨by rw [Nat.add_mul, Nat.one_mul]; omega, ?_⟩
    intro g hg
    rcases Nat.lt_or_ge (n / d) g with hlt | hge
    · omega
    · have : g * d ≤ n / d * d := Nat.mul_le_mul_right d hge
      omega

theorem ceil_unique {n d f : Nat} (hd : 0 < d) (h : IsCeilDiv n d f) :
    f = n / d + (if n % d = 0 then 0 else 1) := by
  have hs : IsCeilDiv (n * 1) d (mulDivCeil n 1 d) := mulDivCeil_spec n 1 hd
  simp only [mulDivCeil, Nat.mul_one] at hs
  have h1 := h.2 _ hs.1
  have h2 := hs.2 _ h.1
  omega

/-- A ceiling division is at most the floor plus one, and never below the floor. -/
theorem mulDivCeil_bounds (a b d : Nat) :
    a * b / d ≤ mulDivCeil a b d ∧ mulDivCeil a b d ≤ a * b / d + 1 := by
  unfold mulDivCeil
  split <;> omega

theorem mulDivCeil_zero (b d : Nat) : mulDivCeil 0 b d = 0 := by
  simp [mulDivCeil]

end BNBench
