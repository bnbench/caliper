# Adding a ruleset

A ruleset is everything Caliper needs to check one family of contracts: where they are, what their code
should be, how they compute a fee, and which logs show what they did. BNBench has two
(`bnbench-set1@1`, `bnbench-set2@1`). Another launchpad, or a new BNBench contract set, is a third.

## What to write

1. **Addresses.** One `SetAddresses` (`packages/caliper/src/capture.ts`) per deployment: launchpad, hook
   or fee contract, vault, router, pool manager, quote token, first block. Keep them in a deployment
   file like `contracts/deployments/56.json`. Never apply today's settings to an older pool: resolve
   each coin from its own launch transaction.
2. **Reference builds.** Add the contracts to `packages/caliper/scripts/build-references.mjs`. It
   compiles them with the settings in `contracts/foundry.toml`, zeroes the immutable slots and names
   each immutable. `codematch.ts` then compares deployed code byte for byte and computes what every
   immutable should hold. Do not wildcard a slot you cannot compute: report it as observed.
3. **The rules, written again.** A calculator next to `packages/caliper/src/rules.ts`, from the
   contract's source, sharing no code with whatever produced the numbers you are checking. Give it an id
   `<name>@<version>` and bump the version when a rule changes.
4. **What was observed.** In a trade builder like `trade.ts`: take the expected amounts from the rules
   and the pool's launch terms, and the observed amounts from logs of contracts **other than** the one
   under test where you can (the pool manager's swap and claim events, the vault's credit event).
5. **Vectors and, if you can, proofs.** Vectors that your calculator, the contracts (a forge test like
   `contracts/test/caliper/CaliperVectors.t.sol`) and, ideally, a Lean model all agree on. A proof is
   applied to a coin only when the manifest's digests match and that coin's code matched its reference
   build (`proofs.ts`).
6. **Recorded cases.** Capture real coins and trades with `scripts/capture-fixture.mjs` and
   `scripts/capture-trade.mjs`, store them unedited with their blocks and hashes, and test that the
   builders reproduce them. Then change one thing at a time and assert exactly which checks move.

## Rules of the house

- A check has one method label. Do not add labels up into a score.
- `unknown` is an answer. A missing log, a node without old state, a stale index or an unmatched build
  is never a pass.
- Raw integers everywhere. Format for people at the edge, and show the raw number beside it.
- One unit moved between two recipients must fail both checks even when the total agrees.
- A builder is a pure function of its capture. Anything that touches a node lives in `src/node`.
