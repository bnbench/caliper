/-
Caliper: what is proved about the fee split.

Claims T1 (the split conserves the fee and gives each recipient its specified share) and T2 (the fee
dial, referrals and the sitter discount cannot move money they are not meant to move).
-/
import Caliper.Model

namespace BNBench

/-! ### Specifications, written without the model's own functions -/

instance (n d q : Nat) : Decidable (IsFloorDiv n d q) :=
  inferInstanceAs (Decidable (q * d ≤ n ∧ n < (q + 1) * d))

/-- What each recipient of a fee on contract set 2 must get, stated with plain numbers:
    * the protocol's part is `fee × (100 + sniper) / (4 × total)` rounded down, i.e. 25 bps of the base
      plus a quarter of the surcharge, out of a rate of `total` bps;
    * the buyback budget is `buybackShareBps / 10000` of the rest, rounded down;
    * the creator gets all of the rest that the buyback does not;
    * the referrer, when there is one, gets `referralShareBps / 10000` of the protocol's part, rounded
      down, and the protocol keeps the remainder. -/
def RecipientSpecV2 (fee total sniper buybackShareBps referralShareBps : Nat) (hasReferrer : Bool)
    (a : Alloc) : Prop :=
  IsFloorDiv (fee * (100 + sniper)) (4 * total) a.protocol ∧
  IsFloorDiv ((fee - a.protocol) * buybackShareBps) 10000 a.buyback ∧
  a.creator + a.buyback = fee - a.protocol ∧
  (if hasReferrer = true then IsFloorDiv (a.protocol * referralShareBps) 10000 a.referral
   else a.referral = 0) ∧
  a.protocolNet + a.referral = a.protocol

/-- What each recipient of a fee on contract set 1 must get: the protocol's part as on set 2; the rest to
    the creator, or to the buyback on a buyback pool; no referrer. -/
def RecipientSpecV1 (fee total sniper : Nat) (buyback : Bool) (a : Alloc) : Prop :=
  IsFloorDiv (fee * (100 + sniper)) (4 * total) a.protocol ∧
  (if buyback = true then a.creator = 0 ∧ a.buyback = fee - a.protocol
   else a.creator = fee - a.protocol ∧ a.buyback = 0) ∧
  a.referral = 0 ∧ a.protocolNet = a.protocol

instance (fee total sniper b r : Nat) (h : Bool) (a : Alloc) :
    Decidable (RecipientSpecV2 fee total sniper b r h a) :=
  inferInstanceAs (Decidable (
    IsFloorDiv (fee * (100 + sniper)) (4 * total) a.protocol ∧
    IsFloorDiv ((fee - a.protocol) * b) 10000 a.buyback ∧
    a.creator + a.buyback = fee - a.protocol ∧
    (if h = true then IsFloorDiv (a.protocol * r) 10000 a.referral else a.referral = 0) ∧
    a.protocolNet + a.referral = a.protocol))

instance (fee total sniper : Nat) (b : Bool) (a : Alloc) : Decidable (RecipientSpecV1 fee total sniper b a) :=
  inferInstanceAs (Decidable (
    IsFloorDiv (fee * (100 + sniper)) (4 * total) a.protocol ∧
    (if b = true then a.creator = 0 ∧ a.buyback = fee - a.protocol
     else a.creator = fee - a.protocol ∧ a.buyback = 0) ∧
    a.referral = 0 ∧ a.protocolNet = a.protocol))

/-! ### Helpers -/

theorem protocolPart_eq (fee total sniper : Nat) :
    protocolPart fee total sniper = fee * (100 + sniper) / (4 * total) := by
  unfold protocolPart PROTOCOL_FEE_BPS SNIPER_PROTOCOL_DIVISOR
  rw [Nat.mul_comm total 4]

/-- `x * s / 10000 ≤ x` for a share of at most 100%. -/
theorem share_le (x : Nat) {s : Nat} (hs : s ≤ BPS) : x * s / BPS ≤ x := by
  apply Nat.div_le_of_le_mul
  calc x * s ≤ x * BPS := Nat.mul_le_mul_left x hs
    _ = BPS * x := Nat.mul_comm _ _

/-- The protocol's part never exceeds the fee, so `fee - protocolAmount` cannot revert. Needs only that
    the rate includes the protocol's 25 bps and the surcharge: `25 + sniper ≤ total`. -/
theorem protocolPart_le_fee (fee : Nat) {total sniper : Nat} (h : PROTOCOL_FEE_BPS + sniper ≤ total) :
    protocolPart fee total sniper ≤ fee := by
  unfold protocolPart
  apply Nat.div_le_of_le_mul
  have h' : PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper ≤ total * SNIPER_PROTOCOL_DIVISOR := by
    simp only [PROTOCOL_FEE_BPS, SNIPER_PROTOCOL_DIVISOR] at *; omega
  calc fee * (PROTOCOL_FEE_BPS * SNIPER_PROTOCOL_DIVISOR + sniper)
      ≤ fee * (total * SNIPER_PROTOCOL_DIVISOR) := Nat.mul_le_mul_left fee h'
    _ = total * SNIPER_PROTOCOL_DIVISOR * fee := Nat.mul_comm _ _

/-- The rate the hooks compute always includes the protocol's 25 bps and the surcharge. -/
theorem totalBps_ge (creatorBps waiverBps sniper : Nat) :
    PROTOCOL_FEE_BPS + sniper ≤ totalBps creatorBps waiverBps sniper := by
  unfold totalBps; omega

/-! ### T1: conservation, recipient shares, no underflow -/

/-- T1. None of the three subtractions in `_collect` can underflow (revert):
    `fee - protocolAmount`, `creatorPart - buybackAmount`, `protocolAmount - referralAmount`. -/
theorem alloc_no_underflow (fee : Nat) {total sniper share refShare : Nat} (hasReferrer : Bool)
    (ht : PROTOCOL_FEE_BPS + sniper ≤ total) (hs : share ≤ BPS) (hr : refShare ≤ BPS) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    a.protocol ≤ fee ∧ a.buyback ≤ fee - a.protocol ∧ a.referral ≤ a.protocol := by
  have hp := protocolPart_le_fee fee ht
  have hb := share_le (fee - protocolPart fee total sniper) hs
  have hrr := share_le (protocolPart fee total sniper) hr
  simp only [allocateV2]
  refine ⟨hp, hb, ?_⟩
  split
  · exact hrr
  · exact Nat.zero_le _

/-- T1. On contract set 2 the four credits add up to the fee exactly: nothing is created or lost. -/
theorem alloc_conserves (fee : Nat) {total sniper share refShare : Nat} (hasReferrer : Bool)
    (ht : PROTOCOL_FEE_BPS + sniper ≤ total) (hs : share ≤ BPS) (hr : refShare ≤ BPS) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    a.protocolNet + a.referral + a.creator + a.buyback = fee := by
  have hp := protocolPart_le_fee fee ht
  have hb := share_le (fee - protocolPart fee total sniper) hs
  have hrr := share_le (protocolPart fee total sniper) hr
  simp only [allocateV2]
  split <;> omega

/-- T1. On contract set 1 the credits add up to the fee exactly. -/
theorem alloc_conserves_v1 (fee : Nat) {total sniper : Nat} (buyback : Bool)
    (ht : PROTOCOL_FEE_BPS + sniper ≤ total) :
    let a := allocateV1 fee total sniper buyback
    a.protocolNet + a.referral + a.creator + a.buyback = fee := by
  have hp := protocolPart_le_fee fee ht
  simp only [allocateV1]
  split <;> omega

/-- T1. The protocol's part is exactly its specified share. -/
theorem alloc_protocol_spec (fee : Nat) {total : Nat} (sniper share refShare : Nat) (hasReferrer : Bool)
    (ht : 0 < total) :
    IsFloorDiv (fee * (100 + sniper)) (4 * total)
      (allocateV2 fee total sniper share refShare hasReferrer).protocol := by
  simp only [allocateV2]
  rw [protocolPart_eq]
  exact floor_spec _ (by omega)

/-- T1. The buyback budget is exactly its specified share of what is left after the protocol's part. -/
theorem alloc_buyback_spec (fee total sniper share refShare : Nat) (hasReferrer : Bool) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    IsFloorDiv ((fee - a.protocol) * share) 10000 a.buyback := by
  simp only [allocateV2]
  exact floor_spec _ (by decide)

/-- T1. The creator gets everything the protocol and the buyback do not. -/
theorem alloc_creator_spec (fee : Nat) {total sniper share : Nat} (refShare : Nat) (hasReferrer : Bool)
    (hs : share ≤ BPS) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    a.creator + a.buyback = fee - a.protocol := by
  have hb := share_le (fee - protocolPart fee total sniper) hs
  simp only [allocateV2]
  exact Nat.sub_add_cancel hb

/-- T1. The referrer's credit is exactly its specified share of the protocol's part, and zero when the
    swap names no referrer. -/
theorem alloc_referral_spec (fee total sniper share refShare : Nat) (hasReferrer : Bool) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    if hasReferrer = true then IsFloorDiv (a.protocol * refShare) 10000 a.referral else a.referral = 0 := by
  cases hasReferrer
  · simp [allocateV2]
  · simp only [allocateV2, ite_true]
    exact floor_spec _ (by decide)

/-- T1. The model's split satisfies the whole recipient specification of contract set 2. -/
theorem alloc_meets_spec (fee : Nat) {total sniper share refShare : Nat} (hasReferrer : Bool)
    (ht : PROTOCOL_FEE_BPS + sniper ≤ total) (hs : share ≤ BPS) (hr : refShare ≤ BPS) :
    RecipientSpecV2 fee total sniper share refShare hasReferrer
      (allocateV2 fee total sniper share refShare hasReferrer) := by
  have ht0 : 0 < total := by simp only [PROTOCOL_FEE_BPS] at ht; omega
  refine ⟨alloc_protocol_spec fee sniper share refShare hasReferrer ht0,
    alloc_buyback_spec fee total sniper share refShare hasReferrer,
    alloc_creator_spec fee refShare hasReferrer hs,
    alloc_referral_spec fee total sniper share refShare hasReferrer, ?_⟩
  have h := (alloc_no_underflow fee hasReferrer ht hs hr).2.2
  simp only [allocateV2] at h ⊢
  omega

/-- T1. The specification leaves no room: any split that meets it is the model's split. A split that
    differs by one unit anywhere therefore fails the specification. -/
theorem spec_unique {fee total sniper share refShare : Nat} {hasReferrer : Bool} {a : Alloc}
    (h : RecipientSpecV2 fee total sniper share refShare hasReferrer a) :
    a = allocateV2 fee total sniper share refShare hasReferrer := by
  obtain ⟨protocol, creator, buyback, protocolNet, referral⟩ := a
  obtain ⟨h1, h2, h3, h4, h5⟩ := h
  simp only at h1 h2 h3 h4 h5
  have e1 : protocol = protocolPart fee total sniper := by
    rw [protocolPart_eq]; exact floor_unique h1
  have e2 : buyback = (fee - protocol) * share / 10000 := floor_unique h2
  have e4 : referral = if hasReferrer = true then protocol * refShare / 10000 else 0 := by
    cases hasReferrer
    · simpa using h4
    · simp only [ite_true] at h4 ⊢; exact floor_unique h4
  subst e1
  simp only [allocateV2, BPS, Alloc.mk.injEq]
  refine ⟨trivial, ?_, e2, ?_, ?_⟩
  · omega
  · cases hasReferrer <;> simp_all <;> omega
  · cases hasReferrer <;> simp_all

/-- T1. The model's split satisfies the recipient specification of contract set 1. -/
theorem alloc_meets_spec_v1 (fee : Nat) {total : Nat} (sniper : Nat) (buyback : Bool) (ht : 0 < total) :
    RecipientSpecV1 fee total sniper buyback (allocateV1 fee total sniper buyback) := by
  refine ⟨?_, ?_, rfl, rfl⟩
  · simp only [allocateV1]; rw [protocolPart_eq]; exact floor_spec _ (by omega)
  · cases buyback <;> simp [allocateV1]

/-- T1. The fee is the least whole number of units that covers the rate: on the two paths charged on
    the amount itself (`exactInBuy`, `exactInSell`) the least `f` with `amount × total ≤ f × 10000`; on
    the two grossed-up paths (`exactOutBuy`, `exactOutSell`) the least `f` with
    `amount × total ≤ f × (10000 − total)`. -/
theorem fee_ceil_spec (path : Path) (amount : Nat) {total : Nat} (ht : total < BPS) :
    IsCeilDiv (amount * total)
      (match path with
        | .exactInBuy | .exactInSell => 10000
        | .exactOutBuy | .exactOutSell => 10000 - total)
      (feeOf path amount total) := by
  have h1 : 0 < BPS := by decide
  have h2 : 0 < BPS - total := by omega
  cases path <;> simp only [feeOf, feeBefore, feeAfter, ite_true] <;>
    first
      | exact mulDivCeil_spec amount total h1
      | exact mulDivCeil_spec amount total h2
      | (simp only [Bool.false_eq_true, ite_false]
         first
           | exact mulDivCeil_spec amount total h1
           | exact mulDivCeil_spec amount total h2)

/-- T1. On a grossed-up path the fee is at least `total` bps of base plus fee: what the trader pays in
    all (buy) or what the pool pays out in all (sell) carries the full rate. -/
theorem fee_grossup_covers (amount : Nat) {total : Nat} (ht : total < BPS) :
    (amount + mulDivCeil amount total (BPS - total)) * total
      ≤ mulDivCeil amount total (BPS - total) * BPS := by
  have h := (mulDivCeil_spec amount total (d := BPS - total) (by omega)).1
  generalize mulDivCeil amount total (BPS - total) = f at h ⊢
  rw [Nat.mul_sub f BPS total] at h
  rw [Nat.add_mul]
  have : f * total ≤ f * BPS := Nat.mul_le_mul_left f (Nat.le_of_lt ht)
  omega

/-! ### T2: the dial, referrals and the sitter discount -/

/-- T2. Turning the fee dial (and nothing else) changes neither the rates, nor the fee the trader pays,
    nor the protocol's part, nor the referrer's credit. -/
theorem dial_preserves_fee (c : PoolCfg) (s : SwapIn) (share' : Nat) :
    let o := settleV2 c s
    let o' := settleV2 { c with buybackShareBps := share' } s
    o'.fee = o.fee ∧ o'.totalBps = o.totalBps ∧ o'.sniperBps = o.sniperBps ∧ o'.waiverBps = o.waiverBps ∧
      o'.alloc.protocol = o.alloc.protocol ∧ o'.alloc.protocolNet = o.alloc.protocolNet ∧
      o'.alloc.referral = o.alloc.referral :=
  ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩

/-- T2. Turning the fee dial only moves money between the creator and the buyback: their sum stays. -/
theorem dial_preserves_creator_part (c : PoolCfg) (s : SwapIn) {share' : Nat}
    (hs : c.buybackShareBps ≤ BPS) (hs' : share' ≤ BPS) :
    let o := settleV2 c s
    let o' := settleV2 { c with buybackShareBps := share' } s
    o'.alloc.creator + o'.alloc.buyback = o.alloc.creator + o.alloc.buyback := by
  simp only [settleV2, settleRatesV2]
  rw [alloc_creator_spec _ _ _ hs, alloc_creator_spec _ _ _ hs']
  rfl

/-- T2. A referrer is paid out of the protocol's part only: whatever the referral share and whether or
    not a referrer is named, the creator's credit, the buyback budget and the protocol's gross part are
    the same, and the protocol's net credit plus the referrer's credit is the protocol's gross part. -/
theorem referral_from_protocol (fee total sniper share : Nat) {refShare : Nat}
    (hasReferrer : Bool) (hr : refShare ≤ BPS) :
    let a := allocateV2 fee total sniper share refShare hasReferrer
    let a0 := allocateV2 fee total sniper share 0 false
    a.creator = a0.creator ∧ a.buyback = a0.buyback ∧ a.protocol = a0.protocol ∧
      a.protocolNet + a.referral = a.protocol := by
  have hrr := share_le (protocolPart fee total sniper) hr
  intro a a0
  refine ⟨rfl, rfl, rfl, ?_⟩
  simp only [a, allocateV2]
  split <;> omega

/-- T2. For a whole swap: changing the referral share or the referrer changes neither the fee nor the
    rates nor the creator's credit nor the buyback budget. -/
theorem referral_preserves_trader_and_creator (c : PoolCfg) (s : SwapIn) (hasRef' : Bool) (refShare' : Nat) :
    let o := settleV2 c s
    let o' := settleV2 c { s with hasReferrer := hasRef', referralShareBps := refShare' }
    o'.fee = o.fee ∧ o'.totalBps = o.totalBps ∧ o'.alloc.creator = o.alloc.creator ∧
      o'.alloc.buyback = o.alloc.buyback ∧ o'.alloc.protocol = o.alloc.protocol :=
  ⟨rfl, rfl, rfl, rfl, rfl⟩

/-- T2. The sitter discount cannot cut the base protocol charge. On an exact-input sell with fee base
    `q`, whatever part `waiver` of the creator's rate is waived, the protocol's part of the fee is at
    least 25 bps of `q` rounded down. -/
theorem sitter_keeps_protocol_floor (q creatorBps waiver : Nat) :
    q * PROTOCOL_FEE_BPS / BPS ≤
      protocolPart (feeOf .exactInSell q (totalBps creatorBps waiver 0)) (totalBps creatorBps waiver 0) 0 := by
  have ht : 0 < totalBps creatorBps waiver 0 := by unfold totalBps PROTOCOL_FEE_BPS; omega
  generalize totalBps creatorBps waiver 0 = t at ht ⊢
  have hf : q * t ≤ feeOf .exactInSell q t * BPS := by
    simp only [feeOf, feeAfter, Bool.false_eq_true, ite_false]
    exact (mulDivCeil_spec q t (by decide)).1
  generalize feeOf .exactInSell q t = f at hf ⊢
  rw [protocolPart_eq]
  simp only [PROTOCOL_FEE_BPS, BPS] at hf ⊢
  have hA : q * 25 / 10000 * 10000 ≤ q * 25 := Nat.div_mul_le_self _ _
  generalize q * 25 / 10000 = A at hA ⊢
  apply (Nat.le_div_iff_mul_le (by omega)).mpr
  -- A * (4t) * 10000 ≤ (q*25) * (4t) = (q*t) * 100 ≤ f * 10000 * 100
  apply Nat.le_of_mul_le_mul_right (c := 10000) _ (by decide)
  calc A * (4 * t) * 10000 = A * 10000 * (4 * t) := by ac_rfl
    _ ≤ q * 25 * (4 * t) := Nat.mul_le_mul_right _ hA
    _ = q * t * 100 := by
        have : q * 25 * (4 * t) = q * t * (25 * 4) := by ac_rfl
        exact this
    _ ≤ f * 10000 * 100 := Nat.mul_le_mul_right _ hf
    _ = f * (100 + 0) * 10000 := by
        have : f * 10000 * 100 = f * 100 * 10000 := by ac_rfl
        exact this

/-- T2. Nor can the discount inflate it: the protocol's part is at most one unit above 25 bps of `q`
    rounded down (the unit comes from rounding the fee up). -/
theorem sitter_protocol_within_one (q creatorBps waiver : Nat) :
    protocolPart (feeOf .exactInSell q (totalBps creatorBps waiver 0)) (totalBps creatorBps waiver 0) 0
      ≤ q * PROTOCOL_FEE_BPS / BPS + 1 := by
  have ht : 25 ≤ totalBps creatorBps waiver 0 := by unfold totalBps PROTOCOL_FEE_BPS; omega
  generalize totalBps creatorBps waiver 0 = t at ht ⊢
  have hf : feeOf .exactInSell q t * 10000 ≤ q * t + 10000 := by
    simp only [feeOf, feeAfter, Bool.false_eq_true, ite_false, BPS]
    have hb := (mulDivCeil_bounds q t 10000).2
    have hd : q * t / 10000 * 10000 ≤ q * t := Nat.div_mul_le_self _ _
    have h : mulDivCeil q t 10000 * 10000 ≤ (q * t / 10000 + 1) * 10000 := Nat.mul_le_mul_right _ hb
    rw [Nat.add_mul, Nat.one_mul] at h
    exact Nat.le_trans h (Nat.add_le_add_right hd _)
  generalize feeOf .exactInSell q t = f at hf ⊢
  rw [protocolPart_eq]
  simp only [PROTOCOL_FEE_BPS, BPS]
  have hP : f * (100 + 0) / (4 * t) * (4 * t) ≤ f * (100 + 0) := Nat.div_mul_le_self _ _
  generalize f * (100 + 0) / (4 * t) = P at hP ⊢
  have hB : q * 25 < (q * 25 / 10000 + 1) * 10000 := (floor_spec (q * 25) (by decide : 0 < 10000)).2
  generalize q * 25 / 10000 = B at hB ⊢
  apply Nat.le_of_not_lt
  intro hlt
  have h4 : (B + 2) * t ≤ P * t := Nat.mul_le_mul_right t (by omega : B + 2 ≤ P)
  have h3 : q * 25 * t < (B + 1) * 10000 * t := Nat.mul_lt_mul_of_pos_right hB (by omega)
  have e1 : P * (4 * t) = 4 * (P * t) := by ac_rfl
  have e2 : (B + 2) * t = B * t + 2 * t := by rw [Nat.add_mul]
  have e3 : q * 25 * t = 25 * (q * t) := by ac_rfl
  have e4 : (B + 1) * 10000 * t = 10000 * (B * t) + 10000 * t := by
    rw [Nat.add_mul, Nat.add_mul, Nat.one_mul]
    congr 1
    ac_rfl
  omega

/-- T2, as a statement about a whole swap on contract set 2: for any pool, any seller and any seat
    time, an exact-input sell with fee base `q` credits the protocol (before the referrer's share) at
    least 25 bps of `q` rounded down. -/
theorem sitter_keeps_protocol_floor_settle (c : PoolCfg) (s : SwapIn) (hp : s.path = .exactInSell) :
    s.amount * PROTOCOL_FEE_BPS / BPS ≤ (settleV2 c s).alloc.protocol := by
  have hs : sniperBps c.sniperFeeBps c.sniperDuration s.elapsed s.path.isBuy s.exempt = 0 := by
    simp [sniperBps, hp, Path.isBuy]
  simp only [settleV2, settleRatesV2, allocateV2, hs]
  rw [hp]
  exact sitter_keeps_protocol_floor _ _ _

/-- T2. Contract set 1's split is contract set 2's with the dial at 0% (creator pool) or 100% (buyback
    pool) and no referrer. -/
theorem v1_is_v2_special_case (fee total sniper refShare : Nat) :
    allocateV1 fee total sniper false = allocateV2 fee total sniper 0 refShare false ∧
      allocateV1 fee total sniper true = allocateV2 fee total sniper BPS refShare false := by
  constructor
  · simp [allocateV1, allocateV2]
  · simp [allocateV1, allocateV2, BPS]

end BNBench
