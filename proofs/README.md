# Caliper: proofs

Machine-checked proofs of the arithmetic behind BNBench's trading fees and its Rune unit conversion, and
the tests that tie the proved model to the contracts as deployed.

It is a Lean 4 project with no dependency: no Mathlib, nothing downloaded besides the toolchain pinned
in `lean-toolchain` (`leanprover/lean4:v4.36.0`). A full build takes under a minute.

## What is proved, and what is not

**Proved** (by Lean's kernel, for every input in the stated range, not for samples):

| Claim | In short |
| --- | --- |
| `fees.conservation` | The creator's, the buyback's, BNBench's and the referrer's parts add up to the fee exactly. |
| `fees.recipient-shares` | Each recipient gets exactly its specified share, and no other split meets the specification. |
| `fees.rounding` | The fee is the smallest whole number of units that covers the rate, on all four kinds of swap. |
| `fees.dial` | The fee dial moves money between the creator and the buyback only. |
| `fees.referral` | A referrer is paid out of BNBench's part only. |
| `fees.sitter-protocol-floor` | The sitter discount never lowers BNBench's 25 bps. |
| `fees.set1-is-special-case` | The first contract set is the second with the dial at 0% or 100% and no referrer. |
| `sniper.bounded-decaying` | The surcharge is bounded, never rises, ends at expiry, and skips sells and the launch's own buy. |
| `rates.total-below-100` | The total rate is never zero and never above 52.25%. |
| `sitter.waiver` | The discount grows with seat time, is capped, and is complete at 30 days. |
| `units.exact-conversion` | Rune units and token units convert without loss, and only whole Rune units are accepted. |
| `units.coverage` | "Covered" means exactly what it says; one raw unit short is not covered. |
| `widths.no-overflow` | On the documented range nothing overflows, so the contracts compute the model's numbers. |
| `example.required` | The worked example (12,500 = 6,000 + 4,000 + 1,750 + 750), and that a one-unit shift is rejected. |

`claims.json` holds the full wording of each claim, the theorems behind it, the Solidity it is about,
its assumptions and what it leaves out. Read the assumptions: a proof says what follows from them.

**Not proved** (also listed in `claims.json` under `notProved`):

- That the deployed Solidity, or its bytecode, computes what the Lean model computes. This is **tested,
  not proved** (see "The model and the contracts" below).
- Uniswap v4's PoolManager: how much a pool trades for an amount, its price and its accounting.
- The behaviour of other tokens.
- The coin's seat-time bookkeeping, and whether a listed router names the seller truthfully.
- The fee vault's later payouts.
- The value of anything in money.
- Bitcoin custody, the attester's honesty, and anybody's future behaviour.
- That the specification is the right one. It is our reading of the documented rules, written with
  plain numbers in `Caliper/Fees.lean` (`RecipientSpecV2`, `RecipientSpecV1`), `Rates.lean` and
  `Units.lean`, for anyone to read and dispute.

## Layout

| File | What it holds |
| --- | --- |
| `Caliper/Basic.lean` | Rounded division (`mulDivFloor`, `mulDivCeil`) and what "rounded down" and "rounded up" mean. |
| `Caliper/Model.lean` | The model: one executable definition per piece of Solidity. No theorems. |
| `Caliper/Fees.lean` | The recipient specification and the fee theorems. |
| `Caliper/Rates.lean` | The surcharge, the total rate and the sitter discount. |
| `Caliper/Units.lean` | Rune units, token units and coverage. |
| `Caliper/Widths.lean` | No number leaves 256 bits (or the 128 bits the pool uses) on the documented range. |
| `Caliper/Example.lean` | The worked example and its altered versions. |
| `Caliper/Cases.lean` | The shape of a test case, shared by the two programs below. |
| `Vectors.lean` | `lake exe vectors`: writes the test vectors from the model. |
| `Check.lean` | `lake exe check <file>...`: compares the model with cases somebody else produced. |
| `Negative/*.lean` | False claims. They must fail to compile, and are not part of the build. |
| `claims.json` | Every claim, in words, with its theorems, Solidity, assumptions and exclusions. |
| `vectors/*.json` | The generated vectors (committed; the check regenerates and compares them). |
| `manifest.json` | Written by `scripts/check.sh`: hashes of everything above and each theorem's axioms. |
| `scripts/check.sh` | The whole check. |

## The model and the Solidity

`Model.lean` works on unbounded natural numbers. `Widths.lean` proves that on the documented range every
intermediate value fits the contracts' 256-bit numbers, so nothing can overflow there and Solidity's
checked arithmetic gives the same result.

| Lean (`BNBench.`) | Solidity, first set (`contracts/src/`) | Solidity, second set (`contracts/src/v2/`) |
| --- | --- | --- |
| `mulDivCeil`, `mulDivFloor` | OpenZeppelin `Math.mulDiv` | the same |
| `sniperBps` | `BNBenchHook._feeBps` | `BNBenchHookV2._rates` |
| `sitterWaiver`, `sitterApplies` | none | `BNBenchHookV2._sitterWaiver`, `_rates`, `_seller` |
| `totalBps` | `BNBenchHook._feeBps` | `BNBenchHookV2._rates` |
| `feeBefore` (buy naming what it pays: plain; sell naming what it receives: grossed up) | `BNBenchHook.beforeSwap` | `BNBenchHookV2.beforeSwap` |
| `feeAfter` (sell naming the coins sold: plain; buy naming the coins bought: grossed up) | `BNBenchHook._afterFee` | `BNBenchHookV2._afterFee` |
| `protocolPart` | `BNBenchHook._protocolPart` | inline in `BNBenchHookV2._collect` |
| `allocateV1` | `BNBenchHook._collect` | none |
| `allocateV2` | none | `BNBenchHookV2._collect` |
| `settleV1`, `settleV2` | the whole fee path of one swap | the same |
| `unitScale`, `toTokenUnits`, `toRuneUnits`, `validBridgeAmount` | `RuneBridge.registerCoin`, `bridgeToRune`, `release` | the same contract serves both sets |
| `requiredBacking`, `covered`, `shortfall`, `excess` | `RuneBridge.runesOutstanding` and the `ExceedsBacking` check | the same |

The constants (`BPS` 10000, `PROTOCOL_FEE_BPS` 25, the caps, 30 days) are copied from
`contracts/src/lib/Constants.sol` and the hooks.

### How the fit is tested

The Lean model is not extracted from the Solidity and the Solidity is not generated from Lean. Two test
directions connect them, both on the real hooks, vaults, router and launchpads over the real Uniswap v4
PoolManager (`contracts/test/caliper/`):

1. **Vectors on the contracts** (`CaliperVectors.t.sol`). `lake exe vectors` writes, for buys that name
   the amount paid (the one kind of swap where the test controls the fee base), what the model says
   every recipient gets. The test launches a pool per configuration, makes each swap, and compares the
   fee, each credit, the buyback's budget and the referrer with the model to the unit. 596 swaps, both
   sets.
2. **The contracts' behaviour checked by the model** (`CaliperObserved.t.sol`). For the other three
   kinds of swap the fee base is the pool's own amount, and a sitter discount depends on the coin's
   bookkeeping, so the test makes seeded swaps, records what the contracts did in the vectors' own
   format under `contracts/test/caliper/out/`, and `lake exe check` recomputes every case with the model.

`CaliperBridgeUnits.t.sol` runs `vectors/units.json` on the real `RuneBridge`: the stored scale, which
amounts it accepts and refuses, its own `runesOutstanding` and counters after a request is marked sent, and
that it then holds exactly the model's required backing.

`CaliperScenarios.t.sol` adds the named cases with every expected number
written by hand in the test (not taken from the model): the worked example, the fee dial, dust, the
surcharge's timeline, seat times, referrers, a coin paired with another coin, two swaps in one
transaction; and the refusals: rates above the caps at registration, a swap a price limit would leave
half filled, no discount through a router the hook does not trust, no surcharge on the launch's own buy.

Agreement on these cases is evidence, not proof, that the contracts follow the model.

## Running it

Install [elan](https://github.com/leanprover/elan); it reads `lean-toolchain` and fetches the pinned
Lean on first use.

```sh
cd proofs
lake build                      # the library and both programs
lake exe vectors                # rewrite vectors/*.json from the model (deterministic)
lake exe check vectors/fees.json vectors/sitter.json vectors/units.json
scripts/check.sh                # everything below, then manifest.json
scripts/check.sh --with-forge   # the same, plus the real contracts (needs foundry)
```

`scripts/check.sh` fails unless all of this holds:

1. `lake build` succeeds without a warning (an unfinished proof is a warning).
2. No source uses `sorry`, `admit`, `axiom`, `unsafe`, `implemented_by`, `native_decide`, `csimp`,
   `extern`, `opaque` or `partial`.
3. The theorems in the sources and the theorems in `claims.json` are the same list, and
   `#print axioms` shows each depends on nothing beyond Lean's three standard axioms: `propext`,
   `Quot.sound`, `Classical.choice`. (Seven theorems show `Classical.choice`. No proof here
   names it; it comes in through lemmas of Lean's own library that the tactics apply. The manifest
   lists the axioms of every theorem.)
4. Every file in `Negative/` fails to compile, with exactly one error, and that error is Lean stating
   the claim is false. A checker that accepts anything would pass a build; this shows it does not.
5. `lake exe vectors` reproduces `vectors/` byte for byte, and the model agrees with them.
6. With `--with-forge`: the tests in `contracts/test/caliper/` pass and `lake exe check` finds no case
   where the contracts and the model differ.

It then writes `manifest.json`. Everything under `proof` there depends on the files alone, and
`proofDigest` is the SHA-256 of that part; `build` (date, git revision) and `contractComparison` are
outside the digest.

`lake exe check` exits 0 when every case agrees, 1 when any differs (each difference is printed as
`DIFF <id>: <field>: model X, observed Y`) and 2 when a file cannot be read.

## Changing something

- A new theorem must be added to `claims.json` (under a claim, or under `helpers`), or the check fails.
- A change to a rule in the contracts needs the same change in `Model.lean`; the theorems then either
  still hold or the build says which do not. Regenerate the vectors and commit them.
- A weaker statement is a different claim. Change its wording in `claims.json` in the same commit.
