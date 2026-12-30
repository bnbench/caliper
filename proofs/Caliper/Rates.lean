/-
Caliper: what is proved about the rates.

Claim T3: the anti-sniper surcharge is bounded, never rises with time, and is zero at and after expiry,
when it is off, for the launch's own buy and for sells. Also: the sitter waiver never exceeds the
creator's rate, and the total rate stays far enough below 100% that no division in the hooks can be by
zero.
-/
import Caliper.Model

namespace BNBench

/-! ### T3: the anti-sniper surcharge -/

/-- T3. The surcharge never exceeds the pool's starting rate. -/
theorem sniper_le_fee (feeBps dur elapsed : Nat) (isBuy exempt : Bool) :
    sniperBps feeBps dur elapsed isBuy exempt ≤ feeBps := by
  unfold sniperBps
  split
  · apply Nat.div_le_of_le_mul
    rw [Nat.mul_comm dur feeBps]
    exact Nat.mul_le_mul_left feeBps (Nat.sub_le dur elapsed)
  · exact Nat.zero_le _

/-- T3. With the starting rate within the cap the hooks enforce at registration, the surcharge is at
    most 5000 bps (50%). -/
theorem sniper_bounded {feeBps : Nat} (dur elapsed : Nat) (isBuy exempt : Bool)
    (hf : feeBps ≤ MAX_SNIPER_FEE_BPS) :
    sniperBps feeBps dur elapsed isBuy exempt ≤ feeBps ∧
      sniperBps feeBps dur elapsed isBuy exempt ≤ 5000 :=
  ⟨sniper_le_fee _ _ _ _ _, Nat.le_trans (sniper_le_fee _ _ _ _ _) hf⟩

/-- T3. The surcharge never rises as time passes: later is never dearer. -/
theorem sniper_antitone (feeBps dur : Nat) {e1 e2 : Nat} (isBuy exempt : Bool) (h : e1 ≤ e2) :
    sniperBps feeBps dur e2 isBuy exempt ≤ sniperBps feeBps dur e1 isBuy exempt := by
  unfold sniperBps
  by_cases h2 : isBuy = true ∧ feeBps ≠ 0 ∧ exempt = false ∧ e2 < dur
  · have h1 : isBuy = true ∧ feeBps ≠ 0 ∧ exempt = false ∧ e1 < dur :=
      ⟨h2.1, h2.2.1, h2.2.2.1, Nat.lt_of_le_of_lt h h2.2.2.2⟩
    rw [ite_eq_left h2, ite_eq_left h1]
    apply Nat.div_le_div_right
    exact Nat.mul_le_mul_left feeBps (Nat.sub_le_sub_left h dur)
  · rw [ite_eq_right h2]
    exact Nat.zero_le _

/-- T3. At expiry and at any time after it the surcharge is zero. -/
theorem sniper_zero_at_expiry (feeBps : Nat) {dur elapsed : Nat} (isBuy exempt : Bool) (h : dur ≤ elapsed) :
    sniperBps feeBps dur elapsed isBuy exempt = 0 := by
  unfold sniperBps
  rw [ite_eq_right]
  intro hc
  exact absurd hc.2.2.2 (Nat.not_lt.mpr h)

/-- T3. A pool with anti-sniper off (starting rate 0) never charges a surcharge. -/
theorem sniper_disabled (dur elapsed : Nat) (isBuy exempt : Bool) :
    sniperBps 0 dur elapsed isBuy exempt = 0 := by
  simp [sniperBps]

/-- T3. The launch's own first buy (sender is the pool's launchpad) pays no surcharge. -/
theorem sniper_exempt (feeBps dur elapsed : Nat) (isBuy : Bool) :
    sniperBps feeBps dur elapsed isBuy true = 0 := by
  simp [sniperBps]

/-- T3. A sell never pays the surcharge. -/
theorem sniper_sell_zero (feeBps dur elapsed : Nat) (exempt : Bool) :
    sniperBps feeBps dur elapsed false exempt = 0 := by
  simp [sniperBps]

/-- T3. At the moment the pool opens a buy pays the whole starting rate. -/
theorem sniper_starts_full (feeBps : Nat) {dur : Nat} (hd : 0 < dur) :
    sniperBps feeBps dur 0 true false = feeBps := by
  unfold sniperBps
  by_cases hf : feeBps = 0
  · simp [hf]
  · rw [ite_eq_left ⟨rfl, hf, rfl, hd⟩, Nat.sub_zero]
    exact Nat.mul_div_cancel feeBps hd

/-- T3. One second before expiry the surcharge is `feeBps / dur` rounded down: the last step. -/
theorem sniper_last_second {feeBps dur : Nat} (hf : feeBps ≠ 0) (hd : 0 < dur) :
    sniperBps feeBps dur (dur - 1) true false = feeBps / dur := by
  unfold sniperBps
  rw [ite_eq_left ⟨rfl, hf, rfl, by omega⟩]
  have : dur - (dur - 1) = 1 := by omega
  rw [this, Nat.mul_one]

/-! ### The total rate -/

/-- With the caps the hooks enforce at registration (creator ≤ 200 bps, surcharge ≤ 5000 bps), the total
    rate is at most 5225 bps. So `BPS - total` in the grossed-up fee is at least 4775: never zero, never
    an underflow. -/
theorem total_lt_bps {creatorBps feeBps : Nat} (waiverBps dur elapsed : Nat) (isBuy exempt : Bool)
    (hc : creatorBps ≤ MAX_CREATOR_FEE_BPS) (hf : feeBps ≤ MAX_SNIPER_FEE_BPS) :
    totalBps creatorBps waiverBps (sniperBps feeBps dur elapsed isBuy exempt) ≤ 5225 ∧
      totalBps creatorBps waiverBps (sniperBps feeBps dur elapsed isBuy exempt) < BPS := by
  have hs := (sniper_bounded dur elapsed isBuy exempt hf).2
  simp only [totalBps, PROTOCOL_FEE_BPS, MAX_CREATOR_FEE_BPS, BPS] at *
  omega

/-- The total rate is never zero: the protocol's 25 bps are always in it. -/
theorem total_pos (creatorBps waiverBps sniper : Nat) : 0 < totalBps creatorBps waiverBps sniper := by
  unfold totalBps PROTOCOL_FEE_BPS; omega

/-! ### The sitter waiver -/

/-- The waiver is never more than the creator's rate, so `creator -= waiver` cannot underflow, given a
    discount share of at most 100% (enforced at registration). -/
theorem waiver_le_creator (creatorBps : Nat) {discountBps : Nat} (seat : Nat) (hd : discountBps ≤ BPS) :
    sitterWaiver creatorBps discountBps seat ≤ creatorBps := by
  unfold sitterWaiver
  apply Nat.div_le_of_le_mul
  have hm : min seat SITTER_FULL_AFTER ≤ SITTER_FULL_AFTER := Nat.min_le_right _ _
  calc creatorBps * discountBps * min seat SITTER_FULL_AFTER
      ≤ creatorBps * BPS * SITTER_FULL_AFTER :=
        Nat.mul_le_mul (Nat.mul_le_mul_left creatorBps hd) hm
    _ = BPS * SITTER_FULL_AFTER * creatorBps := by ac_rfl

/-- The waiver is never more than the pool's largest discount, `creatorBps × discountBps / 10000`. -/
theorem waiver_le_max (creatorBps discountBps seat : Nat) :
    sitterWaiver creatorBps discountBps seat ≤ creatorBps * discountBps / BPS := by
  unfold sitterWaiver
  have hm : min seat SITTER_FULL_AFTER ≤ SITTER_FULL_AFTER := Nat.min_le_right _ _
  calc creatorBps * discountBps * min seat SITTER_FULL_AFTER / (BPS * SITTER_FULL_AFTER)
      ≤ creatorBps * discountBps * SITTER_FULL_AFTER / (BPS * SITTER_FULL_AFTER) :=
        Nat.div_le_div_right (Nat.mul_le_mul_left _ hm)
    _ = creatorBps * discountBps / BPS := Nat.mul_div_mul_right _ _ (by decide)

/-- A longer seat never gets a smaller waiver. -/
theorem waiver_monotone (creatorBps discountBps : Nat) {s1 s2 : Nat} (h : s1 ≤ s2) :
    sitterWaiver creatorBps discountBps s1 ≤ sitterWaiver creatorBps discountBps s2 := by
  unfold sitterWaiver
  apply Nat.div_le_div_right
  apply Nat.mul_le_mul_left
  have h1 : min s1 SITTER_FULL_AFTER ≤ s1 := Nat.min_le_left _ _
  have h2 : min s1 SITTER_FULL_AFTER ≤ SITTER_FULL_AFTER := Nat.min_le_right _ _
  exact Nat.le_min.mpr ⟨Nat.le_trans h1 h, h2⟩

/-- From 30 days of seat time on, the waiver is the pool's largest discount exactly. -/
theorem waiver_full_at_30d (creatorBps discountBps : Nat) {seat : Nat} (h : SITTER_FULL_AFTER ≤ seat) :
    sitterWaiver creatorBps discountBps seat = creatorBps * discountBps / BPS := by
  unfold sitterWaiver
  rw [Nat.min_eq_right h]
  exact Nat.mul_div_mul_right _ _ (by decide)

/-- No seat time, no waiver. -/
theorem waiver_zero_at_zero (creatorBps discountBps : Nat) : sitterWaiver creatorBps discountBps 0 = 0 := by
  simp [sitterWaiver]

/-- A waiver is given only on an exact-input sell by an eligible seller; every other swap gets none. -/
theorem waiver_only_on_eligible_sell (path : Path) (eligible : Bool) (creatorBps discountBps seat : Nat)
    (h : path ≠ Path.exactInSell ∨ eligible = false) :
    sitterApplies path eligible creatorBps discountBps seat = 0 := by
  unfold sitterApplies
  rw [ite_eq_right]
  intro hc
  rcases h with h | h
  · exact h hc.1
  · rw [h] at hc; exact Bool.false_ne_true hc.2

end BNBench
