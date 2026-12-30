/-
`lake exe vectors [outDir]`: writes the test vectors the model defines (default outDir: `vectors`).

  fees.json        every fee case with the model's answer (schema caliper-vectors/1)
  fees.forge.json  the exact-input-buy cases a forge test can drive, as flat arrays
  sitter.json      sitter waivers (schema caliper-sitter/1)
  units.json       Rune/token conversion and coverage (schema caliper-units/1)

Deterministic: fixed seed, fixed order, no clock. Running it twice gives identical bytes.
-/
import Caliper.Cases

open BNBench

def SEED : Nat := 20261230

/-- A 64-bit linear congruential generator (Knuth's MMIX constants). -/
structure Rng where
  s : Nat

def Rng.next (r : Rng) : Rng := ⟨(6364136223846793005 * r.s + 1442695040888963407) % 2 ^ 64⟩

/-- A number below `n` (n > 0), from the generator's high 32 bits. -/
def Rng.below (r : Rng) (n : Nat) : Nat × Rng :=
  let r' := r.next
  ((r'.s / 2 ^ 32) % n, r')

def Rng.pick {α : Type} [Inhabited α] (r : Rng) (xs : Array α) : α × Rng :=
  let (i, r') := r.below xs.size
  (xs[i]!, r')

def Rng.bool (r : Rng) : Bool × Rng :=
  let (i, r') := r.below 2
  (i == 1, r')

/-- A number of at most `bits` bits, built 32 bits at a time. -/
def Rng.bits (r : Rng) (bits : Nat) : Nat × Rng := Id.run do
  let mut acc := 0
  let mut g := r
  for _ in [0:(bits + 31) / 32] do
    let (x, g') := g.below (2 ^ 32)
    acc := acc * 2 ^ 32 + x
    g := g'
  return (acc % 2 ^ bits, g)

def pad4 (n : Nat) : String :=
  let s := toString n
  String.ofList (List.replicate (4 - s.length) '0') ++ s

def q (s : String) : String := "\"" ++ s ++ "\""
def b (x : Bool) : String := if x then "true" else "false"

def expectJson (e : FeeExpect) : String :=
  "{\"totalBps\":" ++ toString e.totalBps ++ ",\"sniperBps\":" ++ toString e.sniperBps
    ++ ",\"fee\":" ++ q (toString e.fee) ++ ",\"protocol\":" ++ q (toString e.protocol)
    ++ ",\"creator\":" ++ q (toString e.creator) ++ ",\"buyback\":" ++ q (toString e.buyback)
    ++ ",\"protocolNet\":" ++ q (toString e.protocolNet) ++ ",\"referral\":" ++ q (toString e.referral) ++ "}"

def caseJson (c : FeeCase) : String :=
  "{\"id\":" ++ q c.id ++ ",\"set\":" ++ toString c.set ++ ",\"path\":" ++ q c.path.name
    ++ ",\"amount\":" ++ q (toString c.amount) ++ ",\"creatorFeeBps\":" ++ toString c.creatorFeeBps
    ++ ",\"buybackShareBps\":" ++ toString c.buybackShareBps ++ ",\"sniperFeeBps\":" ++ toString c.sniperFeeBps
    ++ ",\"sniperDuration\":" ++ toString c.sniperDuration ++ ",\"elapsed\":" ++ toString c.elapsed
    ++ ",\"exempt\":" ++ b c.exempt ++ ",\"waiverBps\":" ++ toString c.waiverBps
    ++ ",\"hasReferrer\":" ++ b c.hasReferrer ++ ",\"referralShareBps\":" ++ toString c.referralShareBps
    ++ ",\"expect\":" ++ expectJson c.eval ++ "}"

def allPaths : Array Path := #[.exactInBuy, .exactOutBuy, .exactInSell, .exactOutSell]

/-- A plain case: no surcharge, no waiver. -/
def plain (set : Nat) (path : Path) (amount creator dial : Nat) (hasRef : Bool) (refShare : Nat) : FeeCase :=
  { id := "", set, path, amount, creatorFeeBps := creator, buybackShareBps := dial, sniperFeeBps := 0,
    sniperDuration := 0, elapsed := 0, exempt := false, waiverBps := 0, hasReferrer := hasRef,
    referralShareBps := refShare }

def ODD : Nat := 123456789012345678

def boundaryAmounts : Array Nat :=
  #[0, 1, 2, 39, 40, 41, 399, 400, 7999, 8000, 1000000, 10 ^ 18, 2 ^ 127 - 1]

/-- The worked example: 1,000,000 in, 12,500 fee, split 6,000 / 4,000 / 1,750 / 750. -/
def exampleCases : Array FeeCase := #[plain 2 .exactInBuy 1000000 100 4000 true 3000]

/-- Boundary amounts × creator rates × paths, on both sets. -/
def amountCases : Array FeeCase := Id.run do
  let mut out := #[]
  for amount in boundaryAmounts do
    for creator in #[0, 1, 100, 200] do
      for path in allPaths do
        out := out.push (plain 2 path amount creator 4000 true 3000)
        out := out.push (plain 1 path amount creator 0 false 0)
  return out

/-- The fee dial at 0%, 40%, 100% (set 2) and creator / buyback pools (set 1). -/
def dialCases : Array FeeCase := Id.run do
  let mut out := #[]
  for creator in #[0, 1, 100, 200] do
    for amount in #[1000000, 41, ODD] do
      for path in #[Path.exactInBuy, Path.exactInSell] do
        for dial in #[0, 4000, 10000] do
          out := out.push (plain 2 path amount creator dial false 3000)
        out := out.push (plain 1 path amount creator 0 false 0)
        out := out.push (plain 1 path amount creator 10000 false 0)
  return out

/-- The anti-sniper surcharge: at the start, one second in, halfway, one second before expiry, at
    expiry, after; an ordinary buy of each kind, the launch's own buy, a sell. -/
def sniperCases : Array FeeCase := Id.run do
  let mut out := #[]
  for (feeBps, dur) in #[(2500, 300), (5000, 3600), (5000, 1), (1, 3600), (2500, 7)] do
    for elapsed in #[0, 1, dur / 2, dur - 1, dur, dur + 1] do
      for (path, exempt) in #[(Path.exactInBuy, false), (Path.exactOutBuy, false), (Path.exactInBuy, true),
          (Path.exactInSell, false)] do
        for set in #[1, 2] do
          for (creator, amount) in #[(0, 1000000), (100, ODD)] do
            let dial := if set = 1 then 0 else 4000
            out := out.push
              { plain set path amount creator dial false 3000 with
                sniperFeeBps := feeBps, sniperDuration := dur, elapsed, exempt }
  return out

/-- A sitter waiver on an exact-input sell: none, one bps, half the creator's rate, all of it. -/
def waiverCases : Array FeeCase := Id.run do
  let mut out := #[]
  for creator in #[1, 100, 200] do
    for waiver in #[0, 1, creator / 2, creator] do
      for dial in #[0, 4000] do
        for hasRef in #[false, true] do
          for amount in #[1000000, ODD] do
            out := out.push { plain 2 .exactInSell amount creator dial hasRef 3000 with waiverBps := waiver }
  return out

/-- Referrals: share 0, 1 bps, 30%, 50%; with and without a referrer. -/
def referralCases : Array FeeCase := Id.run do
  let mut out := #[]
  for refShare in #[0, 1, 3000, 5000] do
    for hasRef in #[false, true] do
      for creator in #[0, 100] do
        for dial in #[0, 4000, 10000] do
          for path in #[Path.exactInBuy, Path.exactInSell] do
            for amount in #[1000000, 39, ODD] do
              out := out.push (plain 2 path amount creator dial hasRef refShare)
  return out

/-- Every amount from 0 to 50 raw units: where rounding shows. -/
def dustCases : Array FeeCase := Id.run do
  let mut out := #[]
  for amount in [0:51] do
    out := out.push (plain 2 .exactInBuy amount 100 4000 true 3000)
    out := out.push (plain 1 .exactInBuy amount 100 10000 false 0)
  return out

/-- Seeded random cases over the whole input domain. -/
def randomCases (n : Nat) : Array FeeCase := Id.run do
  let mut out := #[]
  let mut g : Rng := ⟨SEED⟩
  for _ in [0:n] do
    let (setIdx, g1) := g.below 2
    let set := setIdx + 1
    let (path, g2) := g1.pick allPaths
    let (bitsN, g3) := g2.below 127
    let (amount, g4) := g3.bits (bitsN + 1)
    let (creator, g5) := g4.below 201
    let (dialKind, g6) := g5.below 4
    let (dialRand, g7) := g6.below 10001
    let (sniperOn, g8) := g7.below 3
    let (feeBps, g9) := g8.below 5001
    let (dur, g10) := g9.below 3600
    let (elapsedRand, g11) := g10.below 4000
    let (exemptRoll, g12) := g11.below 8
    let (waiverRand, g13) := g12.below 201
    let (hasRef, g14) := g13.bool
    let (refShare, g15) := g14.below 5001
    let (waiverOn, g16) := g15.bool
    g := g16
    let dial :=
      if set = 1 then (if dialKind % 2 = 0 then 0 else 10000)
      else match dialKind with
        | 0 => 0
        | 1 => 10000
        | _ => dialRand
    let sniperFeeBps := if sniperOn = 0 then 0 else feeBps + (if feeBps = 0 then 1 else 0)
    let sniperDuration := if sniperOn = 0 then 0 else dur + 1
    -- the launch's own buy is an exact-input buy in the block the pool opens
    let exempt := path == Path.exactInBuy && exemptRoll == 0
    let elapsed := if exempt then 0 else if sniperOn = 2 then elapsedRand % (sniperDuration + 1) else elapsedRand
    let waiver := if set = 2 ∧ path = Path.exactInSell ∧ waiverOn then waiverRand % (creator + 1) else 0
    out := out.push
      { id := "", set, path, amount, creatorFeeBps := creator, buybackShareBps := dial, sniperFeeBps,
        sniperDuration, elapsed, exempt, waiverBps := waiver,
        hasReferrer := set = 2 && hasRef && !exempt,
        referralShareBps := if set = 2 then refShare else 0 }
  return out

def withIds (group : String) (cs : Array FeeCase) : Array FeeCase :=
  cs.mapIdx fun i c => { c with id := group ++ "-" ++ pad4 (i + 1) }

def feeCases : Array FeeCase :=
  withIds "example" exampleCases ++ withIds "amount" amountCases ++ withIds "dial" dialCases
    ++ withIds "sniper" sniperCases ++ withIds "waiver" waiverCases ++ withIds "referral" referralCases
    ++ withIds "dust" dustCases ++ withIds "random" (randomCases 400)

def joinLines (xs : Array String) : String := ",\n".intercalate xs.toList

def feesFile (cs : Array FeeCase) : String :=
  "{\"schema\":\"caliper-vectors/1\",\"seed\":" ++ toString SEED ++ ",\"count\":" ++ toString cs.size
    ++ ",\"cases\":[\n" ++ joinLines (cs.map caseJson) ++ "\n]}\n"

/-- Largest fee base the forge test drives through a real pool. -/
def FORGE_MAX_AMOUNT : Nat := 10 ^ 24

/-- Cases a forge test can reproduce on the real contracts with the fee base fully under its control:
    exact-input buys. The launch's own buy only happens at launch, with no referrer. -/
def forgeCases (cs : Array FeeCase) : Array FeeCase :=
  cs.filter fun c =>
    c.path == Path.exactInBuy && c.amount ≤ FORGE_MAX_AMOUNT && c.amount > 0
      && (!c.exempt || (c.elapsed == 0 && !c.hasReferrer))

def arr (xs : Array String) : String := "[" ++ ",".intercalate xs.toList ++ "]"

def forgeFile (cs : Array FeeCase) : String :=
  let n (f : FeeCase → Nat) := arr (cs.map fun c => toString (f c))
  let s (f : FeeCase → Nat) := arr (cs.map fun c => q (toString (f c)))
  let bl (f : FeeCase → Bool) := arr (cs.map fun c => b (f c))
  let e (f : FeeExpect → Nat) := arr (cs.map fun c => q (toString (f c.eval)))
  "{\n\"schema\":\"caliper-vectors-forge/1\",\n\"seed\":" ++ toString SEED
    ++ ",\n\"count\":" ++ toString cs.size
    ++ ",\n\"id\":" ++ arr (cs.map fun c => q c.id)
    ++ ",\n\"set\":" ++ n (·.set)
    ++ ",\n\"amount\":" ++ s (·.amount)
    ++ ",\n\"creatorFeeBps\":" ++ n (·.creatorFeeBps)
    ++ ",\n\"buybackShareBps\":" ++ n (·.buybackShareBps)
    ++ ",\n\"sniperFeeBps\":" ++ n (·.sniperFeeBps)
    ++ ",\n\"sniperDuration\":" ++ n (·.sniperDuration)
    ++ ",\n\"elapsed\":" ++ n (·.elapsed)
    ++ ",\n\"exempt\":" ++ bl (·.exempt)
    ++ ",\n\"hasReferrer\":" ++ bl (·.hasReferrer)
    ++ ",\n\"referralShareBps\":" ++ n (·.referralShareBps)
    ++ ",\n\"totalBps\":" ++ arr (cs.map fun c => toString c.eval.totalBps)
    ++ ",\n\"sniperBps\":" ++ arr (cs.map fun c => toString c.eval.sniperBps)
    ++ ",\n\"fee\":" ++ e (·.fee)
    ++ ",\n\"protocol\":" ++ e (·.protocol)
    ++ ",\n\"creator\":" ++ e (·.creator)
    ++ ",\n\"buyback\":" ++ e (·.buyback)
    ++ ",\n\"protocolNet\":" ++ e (·.protocolNet)
    ++ ",\n\"referral\":" ++ e (·.referral)
    ++ "\n}\n"

/-! ### Sitter -/

def DAY : Nat := 86400

def sitterCases : Array SitterCase := Id.run do
  let mut out : Array SitterCase := #[]
  for creator in #[0, 1, 100, 200] do
    for discount in #[0, 1, 2500, 5000, 10000] do
      for seat in #[0, 1, DAY, 15 * DAY, 30 * DAY - 1, 30 * DAY, 30 * DAY + 1, 31 * DAY, 365 * DAY] do
        out := out.push { id := "", path := .exactInSell, eligible := true, creatorFeeBps := creator,
                          sitterDiscountBps := discount, seat }
  -- not eligible (untrusted router, seat unreadable, coins not in the wallet) and the paths with no discount
  for seat in #[15 * DAY, 31 * DAY] do
    out := out.push { id := "", path := .exactInSell, eligible := false, creatorFeeBps := 100,
                      sitterDiscountBps := 5000, seat }
    for path in #[Path.exactInBuy, Path.exactOutBuy, Path.exactOutSell] do
      out := out.push { id := "", path, eligible := true, creatorFeeBps := 100, sitterDiscountBps := 5000, seat }
  return out.mapIdx fun i c => { c with id := "sitter-" ++ pad4 (i + 1) }

def sitterJson (c : SitterCase) : String :=
  "{\"id\":" ++ q c.id ++ ",\"path\":" ++ q c.path.name ++ ",\"eligible\":" ++ b c.eligible
    ++ ",\"creatorFeeBps\":" ++ toString c.creatorFeeBps ++ ",\"sitterDiscountBps\":" ++ toString c.sitterDiscountBps
    ++ ",\"seat\":" ++ toString c.seat ++ ",\"expect\":{\"waiverBps\":" ++ toString c.eval ++ "}}"

def sitterFile : String :=
  "{\"schema\":\"caliper-sitter/1\",\"count\":" ++ toString sitterCases.size ++ ",\"cases\":[\n"
    ++ joinLines (sitterCases.map sitterJson) ++ "\n]}\n"

/-! ### Units -/

def convCases : Array ConvCase := Id.run do
  let mut out : Array ConvCase := #[]
  for u in #[0, 1, 2, 999999, 1000000, 1000001, ODD % 10 ^ 15, 10 ^ 15 - 1, 10 ^ 15] do
    out := out.push { id := "", tokenDecimals := 18, runeDivisibility := 6, runeUnits := u }
  -- other decimals the bridge accepts (6 to 36), to pin the scale itself
  for dec in #[6, 8, 9, 36] do
    out := out.push { id := "", tokenDecimals := dec, runeDivisibility := 6, runeUnits := 12345 }
  return out.mapIdx fun i c => { c with id := "conv-" ++ pad4 (i + 1) }

def amountUnitCases : Array AmountCase := Id.run do
  let s := 10 ^ 12
  let mut out : Array AmountCase := #[]
  for w in #[0, 1, s - 1, s, s + 1, 2 * s, 2 * s - 1, 5 * 10 ^ 11, 10 ^ 18, 10 ^ 18 + 1, 10 ^ 27, 10 ^ 27 - 1] do
    out := out.push { id := "", tokenDecimals := 18, runeDivisibility := 6, tokenUnits := w }
  return out.mapIdx fun i c => { c with id := "amount-" ++ pad4 (i + 1) }

def coverCases : Array CoverCase := Id.run do
  let s := 10 ^ 12
  let issued := 10 ^ 15
  let mk (custody balance : Nat) : CoverCase :=
    { id := "", tokenDecimals := 18, runeDivisibility := 6, issuedRuneUnits := issued,
      custodyRuneUnits := custody, bridgeTokenBalance := balance }
  let out : Array CoverCase := #[
    mk issued 0,                                   -- zero crossings: nothing outside, nothing locked
    mk issued s,                                   -- nothing outside, a stray token transfer in the bridge
    mk (issued - 1) s,                             -- 1 raw Rune unit outside, exactly backed
    mk (issued - 1) (s - 1),                       -- 1 raw Rune unit outside, 1 raw token unit short
    mk (issued - 1) 0,                             -- 1 raw Rune unit outside, nothing locked
    mk (issued - 1) (s + 1),                       -- 1 raw Rune unit outside, 1 raw token unit over
    mk (issued - 250000000000) (250000000000 * s), -- settled, non-zero
    mk (issued - 250000000000) (250000000000 * s - 1),      -- the same, one unit short
    mk (issued - 250000000000) (250000000000 * s + 5 * s),  -- the same, excess tokens
    mk (issued - 250000000000) (250000000000 * s - s),      -- the same, one whole Rune unit short
    mk 0 (issued * s),                             -- everything outside, fully locked
    mk 0 (issued * s - 1)                          -- everything outside, one unit short
  ]
  return out.mapIdx fun i c => { c with id := "cover-" ++ pad4 (i + 1) }

def convJson (c : ConvCase) : String :=
  "{\"id\":" ++ q c.id ++ ",\"tokenDecimals\":" ++ toString c.tokenDecimals ++ ",\"runeDivisibility\":"
    ++ toString c.runeDivisibility ++ ",\"runeUnits\":" ++ q (toString c.runeUnits)
    ++ ",\"expect\":{\"scale\":" ++ q (toString (unitScale c.tokenDecimals c.runeDivisibility))
    ++ ",\"tokenUnits\":" ++ q (toString c.eval) ++ "}}"

def amountJson (c : AmountCase) : String :=
  let e := c.eval
  "{\"id\":" ++ q c.id ++ ",\"tokenDecimals\":" ++ toString c.tokenDecimals ++ ",\"runeDivisibility\":"
    ++ toString c.runeDivisibility ++ ",\"tokenUnits\":" ++ q (toString c.tokenUnits)
    ++ ",\"expect\":{\"valid\":" ++ b e.valid ++ ",\"runeUnits\":" ++ q (toString e.runeUnits)
    ++ ",\"roundTrip\":" ++ b e.roundTrip ++ "}}"

def coverJson (c : CoverCase) : String :=
  let e := c.eval
  "{\"id\":" ++ q c.id ++ ",\"tokenDecimals\":" ++ toString c.tokenDecimals ++ ",\"runeDivisibility\":"
    ++ toString c.runeDivisibility ++ ",\"issuedRuneUnits\":" ++ q (toString c.issuedRuneUnits)
    ++ ",\"custodyRuneUnits\":" ++ q (toString c.custodyRuneUnits) ++ ",\"bridgeTokenBalance\":"
    ++ q (toString c.bridgeTokenBalance) ++ ",\"expect\":{\"outsideRuneUnits\":" ++ q (toString e.outsideRuneUnits)
    ++ ",\"requiredBacking\":" ++ q (toString e.requiredBacking) ++ ",\"covered\":" ++ b e.covered
    ++ ",\"shortfall\":" ++ q (toString e.shortfall) ++ ",\"excess\":" ++ q (toString e.excess) ++ "}}"

def unitsFile : String :=
  "{\"schema\":\"caliper-units/1\",\"conversions\":[\n" ++ joinLines (convCases.map convJson)
    ++ "\n],\"amounts\":[\n" ++ joinLines (amountUnitCases.map amountJson)
    ++ "\n],\"coverage\":[\n" ++ joinLines (coverCases.map coverJson) ++ "\n]}\n"

def main (args : List String) : IO UInt32 := do
  let dir : System.FilePath := args.head?.getD "vectors"
  IO.FS.createDirAll dir
  let cs := feeCases
  for c in cs do
    if let some why := c.problem? then
      IO.eprintln s!"generator bug: case {c.id} is outside the input domain: {why}"
      return 1
  IO.FS.writeFile (dir / "fees.json") (feesFile cs)
  let fc := forgeCases cs
  IO.FS.writeFile (dir / "fees.forge.json") (forgeFile fc)
  IO.FS.writeFile (dir / "sitter.json") sitterFile
  IO.FS.writeFile (dir / "units.json") unitsFile
  IO.println s!"fees.json: {cs.size} cases; fees.forge.json: {fc.size} cases; sitter.json: {sitterCases.size} cases; units.json: {convCases.size} conversions, {amountUnitCases.size} amounts, {coverCases.size} coverage cases"
  return 0
