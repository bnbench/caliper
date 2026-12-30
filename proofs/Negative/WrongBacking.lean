/-
NEGATIVE TEST. This file must NOT compile (see WrongClaim.lean).

The claim: a bridge holding one raw token unit less than five Rune units need covers them. It does not.
-/
import Caliper

open BNBench

theorem one_unit_short_is_covered :
    covered (toTokenUnits (unitScale 18 6) 5 - 1) (requiredBacking (unitScale 18 6) 5 0) := by
  decide
