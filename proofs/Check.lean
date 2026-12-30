/-
`lake exe check <file>...`: compares files of observed results with the model.

Each file has the schema of one of the vector files (`caliper-vectors/1`, `caliper-sitter/1`,
`caliper-units/1`); its "expect" objects hold what was observed (for example what the real
contracts did in a forge test). Every case where the model disagrees is printed. Exit code: 0 when every
case agrees, 1 when any case differs or is outside the input domain, 2 when a file cannot be read.
-/
import Lean.Data.Json
import Caliper.Cases

open Lean BNBench

def natOf (j : Json) (k : String) : Except String Nat := do
  let v ← j.getObjVal? k
  match v with
  | .str s =>
    match s.toNat? with
    | some n => pure n
    | none => throw s!"field {k}: \"{s}\" is not a decimal number"
  | _ =>
    match v.getNat? with
    | .ok n => pure n
    | .error _ => throw s!"field {k}: not a natural number"

def boolOf (j : Json) (k : String) : Except String Bool := do (← j.getObjVal? k).getBool?
def strOf (j : Json) (k : String) : Except String String := do (← j.getObjVal? k).getStr?
def arrOf (j : Json) (k : String) : Except String (Array Json) := do (← j.getObjVal? k).getArr?

def feeCaseOf (j : Json) : Except String (FeeCase × FeeExpect) := do
  let pathName ← strOf j "path"
  let some path := Path.ofName? pathName | throw s!"unknown path {pathName}"
  let c : FeeCase := {
    id := ← strOf j "id", set := ← natOf j "set", path, amount := ← natOf j "amount",
    creatorFeeBps := ← natOf j "creatorFeeBps", buybackShareBps := ← natOf j "buybackShareBps",
    sniperFeeBps := ← natOf j "sniperFeeBps", sniperDuration := ← natOf j "sniperDuration",
    elapsed := ← natOf j "elapsed", exempt := ← boolOf j "exempt", waiverBps := ← natOf j "waiverBps",
    hasReferrer := ← boolOf j "hasReferrer", referralShareBps := ← natOf j "referralShareBps" }
  let e ← j.getObjVal? "expect"
  let x : FeeExpect := {
    totalBps := ← natOf e "totalBps", sniperBps := ← natOf e "sniperBps", fee := ← natOf e "fee",
    protocol := ← natOf e "protocol", creator := ← natOf e "creator", buyback := ← natOf e "buyback",
    protocolNet := ← natOf e "protocolNet", referral := ← natOf e "referral" }
  pure (c, x)

/-- Differences between the model's answer and the observed one, as "field: model X, observed Y". -/
def feeDiffs (m o : FeeExpect) : List String :=
  let d (name : String) (a b : Nat) : List String :=
    if a = b then [] else [s!"{name}: model {a}, observed {b}"]
  d "totalBps" m.totalBps o.totalBps ++ d "sniperBps" m.sniperBps o.sniperBps ++ d "fee" m.fee o.fee
    ++ d "protocol" m.protocol o.protocol ++ d "creator" m.creator o.creator ++ d "buyback" m.buyback o.buyback
    ++ d "protocolNet" m.protocolNet o.protocolNet ++ d "referral" m.referral o.referral

structure Tally where
  cases : Nat := 0
  bad : Nat := 0

def report (t : Tally) (id : String) (problems : List String) : IO Tally := do
  if problems.isEmpty then
    pure { t with cases := t.cases + 1 }
  else
    for p in problems do IO.println s!"DIFF {id}: {p}"
    pure { cases := t.cases + 1, bad := t.bad + 1 }

def checkFees (j : Json) : ExceptT String IO Tally := do
  let cases ← arrOf j "cases"
  let mut t : Tally := {}
  for cj in cases do
    let (c, observed) ← feeCaseOf cj
    match c.problem? with
    | some why => t ← report t c.id [s!"outside the input domain: {why}"]
    | none => t ← report t c.id (feeDiffs c.eval observed)
  pure t

def checkSitter (j : Json) : ExceptT String IO Tally := do
  let cases ← arrOf j "cases"
  let mut t : Tally := {}
  for cj in cases do
    let pathName ← strOf cj "path"
    let some path := Path.ofName? pathName | throw s!"unknown path {pathName}"
    let c : SitterCase := {
      id := ← strOf cj "id", path, eligible := ← boolOf cj "eligible",
      creatorFeeBps := ← natOf cj "creatorFeeBps", sitterDiscountBps := ← natOf cj "sitterDiscountBps",
      seat := ← natOf cj "seat" }
    let observed ← natOf (← cj.getObjVal? "expect") "waiverBps"
    let problems :=
      if c.creatorFeeBps > MAX_CREATOR_FEE_BPS ∨ c.sitterDiscountBps > BPS then ["outside the input domain"]
      else if c.eval = observed then [] else [s!"waiverBps: model {c.eval}, observed {observed}"]
    t ← report t c.id problems
  pure t

def checkUnits (j : Json) : ExceptT String IO Tally := do
  let mut t : Tally := {}
  for cj in ← arrOf j "conversions" do
    let c : ConvCase := {
      id := ← strOf cj "id", tokenDecimals := ← natOf cj "tokenDecimals",
      runeDivisibility := ← natOf cj "runeDivisibility", runeUnits := ← natOf cj "runeUnits" }
    let e ← cj.getObjVal? "expect"
    let scale ← natOf e "scale"
    let tokens ← natOf e "tokenUnits"
    let ms := unitScale c.tokenDecimals c.runeDivisibility
    t ← report t c.id
      ((if ms = scale then [] else [s!"scale: model {ms}, observed {scale}"])
        ++ (if c.eval = tokens then [] else [s!"tokenUnits: model {c.eval}, observed {tokens}"]))
  for cj in ← arrOf j "amounts" do
    let c : AmountCase := {
      id := ← strOf cj "id", tokenDecimals := ← natOf cj "tokenDecimals",
      runeDivisibility := ← natOf cj "runeDivisibility", tokenUnits := ← natOf cj "tokenUnits" }
    let e ← cj.getObjVal? "expect"
    let o : AmountExpect := { valid := ← boolOf e "valid", runeUnits := ← natOf e "runeUnits",
                              roundTrip := ← boolOf e "roundTrip" }
    let m := c.eval
    t ← report t c.id
      ((if m.valid = o.valid then [] else [s!"valid: model {m.valid}, observed {o.valid}"])
        ++ (if m.runeUnits = o.runeUnits then [] else [s!"runeUnits: model {m.runeUnits}, observed {o.runeUnits}"])
        ++ (if m.roundTrip = o.roundTrip then [] else [s!"roundTrip: model {m.roundTrip}, observed {o.roundTrip}"]))
  for cj in ← arrOf j "coverage" do
    let c : CoverCase := {
      id := ← strOf cj "id", tokenDecimals := ← natOf cj "tokenDecimals",
      runeDivisibility := ← natOf cj "runeDivisibility", issuedRuneUnits := ← natOf cj "issuedRuneUnits",
      custodyRuneUnits := ← natOf cj "custodyRuneUnits", bridgeTokenBalance := ← natOf cj "bridgeTokenBalance" }
    let e ← cj.getObjVal? "expect"
    let o : CoverExpect := {
      outsideRuneUnits := ← natOf e "outsideRuneUnits", requiredBacking := ← natOf e "requiredBacking",
      covered := ← boolOf e "covered", shortfall := ← natOf e "shortfall", excess := ← natOf e "excess" }
    let m := c.eval
    let d (name : String) (a b : Nat) : List String :=
      if a = b then [] else [s!"{name}: model {a}, observed {b}"]
    t ← report t c.id
      (d "outsideRuneUnits" m.outsideRuneUnits o.outsideRuneUnits ++ d "requiredBacking" m.requiredBacking o.requiredBacking
        ++ (if m.covered = o.covered then [] else [s!"covered: model {m.covered}, observed {o.covered}"])
        ++ d "shortfall" m.shortfall o.shortfall ++ d "excess" m.excess o.excess)
  pure t

def checkFile (path : String) : ExceptT String IO Tally := do
  let text ← (IO.FS.readFile path : IO String)
  let j ← Json.parse text
  let schema ← strOf j "schema"
  match schema with
  | "caliper-vectors/1" => checkFees j
  | "caliper-sitter/1" => checkSitter j
  | "caliper-units/1" => checkUnits j
  | other => throw s!"unknown schema {other}"

def main (args : List String) : IO UInt32 := do
  if args.isEmpty then
    IO.eprintln "usage: lake exe check <file>..."
    return 2
  let mut bad := 0
  for path in args do
    let r ← (try (checkFile path).run catch e => pure (.error (toString e)))
    match r with
    | .error e =>
      IO.eprintln s!"{path}: cannot check: {e}"
      return 2
    | .ok t =>
      IO.println s!"{path}: {t.cases} cases, {t.bad} differ from the model"
      bad := bad + t.bad
  return if bad = 0 then 0 else 1
