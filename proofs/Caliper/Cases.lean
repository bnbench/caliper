/-
Caliper: test cases over the model, shared by `lake exe vectors` (writes them) and
`lake exe check` (compares a file of observed results with the model). No proofs here.
-/
import Caliper.Model

namespace BNBench

def Path.name : Path → String
  | .exactInBuy => "exactInBuy"
  | .exactOutBuy => "exactOutBuy"
  | .exactInSell => "exactInSell"
  | .exactOutSell => "exactOutSell"

def Path.ofName? : String → Option Path
  | "exactInBuy" => some .exactInBuy
  | "exactOutBuy" => some .exactOutBuy
  | "exactInSell" => some .exactInSell
  | "exactOutSell" => some .exactOutSell
  | _ => none

/-- One fee case: a swap's inputs, with the sitter waiver already in bps. -/
structure FeeCase where
  id : String
  /-- Contract set: 1 or 2. On set 1 `buybackShareBps` is 0 (creator pool) or 10000 (buyback pool). -/
  set : Nat
  path : Path
  amount : Nat
  creatorFeeBps : Nat
  buybackShareBps : Nat
  sniperFeeBps : Nat
  sniperDuration : Nat
  elapsed : Nat
  exempt : Bool
  waiverBps : Nat
  hasReferrer : Bool
  referralShareBps : Nat
  deriving Repr

structure FeeExpect where
  totalBps : Nat
  sniperBps : Nat
  fee : Nat
  protocol : Nat
  creator : Nat
  buyback : Nat
  protocolNet : Nat
  referral : Nat
  deriving DecidableEq, Repr

/-- Why a case is outside what the contracts can do, if it is. -/
def FeeCase.problem? (c : FeeCase) : Option String :=
  if c.set ≠ 1 ∧ c.set ≠ 2 then some "set must be 1 or 2"
  else if c.creatorFeeBps > MAX_CREATOR_FEE_BPS then some "creatorFeeBps above 200"
  else if c.sniperFeeBps > MAX_SNIPER_FEE_BPS then some "sniperFeeBps above 5000"
  else if c.sniperDuration > MAX_SNIPER_DURATION then some "sniperDuration above 3600"
  else if c.sniperFeeBps ≠ 0 ∧ c.sniperDuration = 0 then some "sniperFeeBps without a duration"
  else if c.buybackShareBps > BPS then some "buybackShareBps above 10000"
  else if c.waiverBps > c.creatorFeeBps then some "waiverBps above creatorFeeBps"
  else if c.waiverBps ≠ 0 ∧ c.path ≠ Path.exactInSell then some "waiver on a path that has none"
  else if c.amount ≥ 2 ^ 127 then some "amount not below 2^127"
  else if c.set = 1 ∧ c.buybackShareBps ≠ 0 ∧ c.buybackShareBps ≠ BPS then some "set 1: dial must be 0 or 10000"
  else if c.set = 1 ∧ (c.waiverBps ≠ 0 ∨ c.hasReferrer = true) then some "set 1 has no waiver and no referrer"
  else if c.set = 2 ∧ c.referralShareBps > MAX_REFERRAL_SHARE_BPS then some "referralShareBps above 5000"
  else none

/-- What the model says the contracts do for this case. -/
def FeeCase.eval (c : FeeCase) : FeeExpect :=
  let o :=
    if c.set = 1 then
      settleV1 c.creatorFeeBps c.sniperFeeBps c.sniperDuration (c.buybackShareBps == BPS) c.path c.amount
        c.elapsed c.exempt
    else
      settleRatesV2 c.creatorFeeBps c.waiverBps c.buybackShareBps c.sniperFeeBps c.sniperDuration c.path
        c.amount c.elapsed c.exempt c.hasReferrer c.referralShareBps
  { totalBps := o.totalBps, sniperBps := o.sniperBps, fee := o.fee, protocol := o.alloc.protocol,
    creator := o.alloc.creator, buyback := o.alloc.buyback, protocolNet := o.alloc.protocolNet,
    referral := o.alloc.referral }

/-- One sitter case: the waiver a seller gets. -/
structure SitterCase where
  id : String
  path : Path
  eligible : Bool
  creatorFeeBps : Nat
  sitterDiscountBps : Nat
  seat : Nat
  deriving Repr

def SitterCase.eval (c : SitterCase) : Nat :=
  sitterApplies c.path c.eligible c.creatorFeeBps c.sitterDiscountBps c.seat

/-- One conversion case: Rune units to token units. -/
structure ConvCase where
  id : String
  tokenDecimals : Nat
  runeDivisibility : Nat
  runeUnits : Nat
  deriving Repr

def ConvCase.eval (c : ConvCase) : Nat := toTokenUnits (unitScale c.tokenDecimals c.runeDivisibility) c.runeUnits

/-- One amount case: is this token amount a whole number of Rune units, and what does it convert to. -/
structure AmountCase where
  id : String
  tokenDecimals : Nat
  runeDivisibility : Nat
  tokenUnits : Nat
  deriving Repr

structure AmountExpect where
  valid : Bool
  runeUnits : Nat
  roundTrip : Bool
  deriving DecidableEq, Repr

def AmountCase.eval (c : AmountCase) : AmountExpect :=
  let scale := unitScale c.tokenDecimals c.runeDivisibility
  { valid := decide (validBridgeAmount scale c.tokenUnits)
    runeUnits := toRuneUnits scale c.tokenUnits
    roundTrip := toTokenUnits scale (toRuneUnits scale c.tokenUnits) == c.tokenUnits }

/-- One coverage case: does the bridge's balance cover the Runes outside custody. -/
structure CoverCase where
  id : String
  tokenDecimals : Nat
  runeDivisibility : Nat
  issuedRuneUnits : Nat
  custodyRuneUnits : Nat
  bridgeTokenBalance : Nat
  deriving Repr

structure CoverExpect where
  outsideRuneUnits : Nat
  requiredBacking : Nat
  covered : Bool
  shortfall : Nat
  excess : Nat
  deriving DecidableEq, Repr

def CoverCase.eval (c : CoverCase) : CoverExpect :=
  let scale := unitScale c.tokenDecimals c.runeDivisibility
  let required := requiredBacking scale c.issuedRuneUnits c.custodyRuneUnits
  { outsideRuneUnits := outsideRuneUnits c.issuedRuneUnits c.custodyRuneUnits
    requiredBacking := required
    covered := decide (covered c.bridgeTokenBalance required)
    shortfall := shortfall c.bridgeTokenBalance required
    excess := excess c.bridgeTokenBalance required }

end BNBench
