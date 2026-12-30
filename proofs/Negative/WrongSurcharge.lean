/-
NEGATIVE TEST. This file must NOT compile (see WrongClaim.lean).

The claim: a 25% surcharge that ran for 300 seconds still charges one bps at second 300. It charges 0.
-/
import Caliper

open BNBench

theorem surcharge_after_expiry : sniperBps 2500 300 300 true false = 1 := by
  decide
