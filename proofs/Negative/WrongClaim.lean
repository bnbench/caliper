/-
NEGATIVE TEST. This file must NOT compile. It is not part of the library; `scripts/check.sh` compiles
it on its own and requires the kernel-checked `decide` to answer "the proposition is false".

The claim: the altered split of the worked example (one unit moved from the creator to the buyback, the
same 12,500 total) satisfies the recipient specification. It does not.
-/
import Caliper

open BNBench

theorem altered_allocation_accepted : RecipientSpecV2 12500 125 0 4000 3000 true alteredAlloc := by
  decide
