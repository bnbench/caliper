# Caliper

Caliper measures a coin against the rules of the contracts that made it, using public chain data, and
shows the result as a list of separate checks. It is the checker behind the Caliper pages of
[BNBench](https://bnbench.fun), a launchpad for Bitcoin Runes on BNB Smart Chain. It only reads: no
wallet, no key, no transaction.

**New here? Read [docs/USING.md](docs/USING.md):** what Caliper is, and how to use it on the website,
from the command line and in your own code, with real output for every step.

Try it in a browser: <https://bnbench.fun/caliper>.

It answers four questions:

1. Did this coin launch with the supply, pool and fees its page shows?
2. Where did the fee of one trade go, to the smallest unit?
3. How many coins back Runes on Bitcoin, and how old is each chain's data?
4. Which rules are fixed, which rest on an operator, and what can you check without BNBench?

There is no score and no badge. Every check has a claim, expected and observed raw integers, a result
(`pass`, `mismatch`, `pending`, `unknown`, `not_applicable`), its sources, and one label for **how** it
was checked:

| Label | Means |
| --- | --- |
| `onchain` | A receipt, log, read or balance at a named block |
| `code_match` | Deployed code equals a build of this repository, immutables computed and compared |
| `model_proved` | A Lean theorem about a model of the rule |
| `simulated` | A test or a local model |
| `reconciled` | Two separately obtained quantities agree |

Anything that could not be read is `unknown` with the reason. It is never turned into a pass.

**Any other token on BNB Smart Chain** gets the general check: who controls it, which powers its code
names (mint, pause, blocklist, fee and limit setters), one simulated buy, transfer and sell with the
tax they pay, and where the pool's liquidity token sits. These are observations with their limits
stated, not a verdict:

```sh
caliper check <token address> --rpc https://bsc-dataseed.bnbchain.org
```

## What is in this repository

| Folder | What |
| --- | --- |
| `packages/caliper` | The library and the `caliper` command: evidence model, the fee rules written again from the Solidity, report builders, recorded mainnet coins and trades |
| `proofs` | Lean 4 proofs about the fee split, the fee dial, referrals, the seat-time discount, the launch surcharge and Rune unit conversion; vectors; the check script |
| `contracts` | The BNBench contracts Caliper checks (two contract sets and the bridge), tests that run the Lean model's vectors on them, and the never-deployed probe the general check simulates a trade with |
| `packages/caliper/examples` | Five short programs to run and copy from: a fee split, a receipt from recorded data, a receipt from your own node, a whole coin report, the general check of any token |
| `docs` | [How to use it](docs/USING.md), [how to add your own rules](docs/ADDING-A-RULESET.md), [how it is built](docs/DESIGN.md), a [design note](docs/GUARDED-EXECUTION.md) |

## Quick start

Needs Node 22 and pnpm 9. Nothing here needs a key, a wallet or a paid node.

```sh
git clone --recurse-submodules https://github.com/bnbench/caliper
cd caliper
pnpm install
pnpm build
pnpm test          # rebuilds reports from recorded mainnet data; no network
```

See where a trade's fee goes, with no node at all:

```sh
node packages/caliper/examples/fee-split.mjs
node packages/caliper/examples/receipt-offline.mjs
```

Check a real trade from your own node (any BNB Smart Chain node; one that keeps old state gives more):

```sh
node packages/caliper/dist/node/cli.js recheck-trade \
  0x500c9eedbe97a1c5ff3cf4714ec8719932d54c770168a3aa77684bba3122759d \
  --rpc https://bsc-dataseed.bnbchain.org \
  --deployments contracts/deployments/56.json
```

```
Sell of COOK in block 140588582, fee base 2776329717201534 BTCB, total rate 163 bps
  creator   expected           38313350097383  observed           38313350097383  pass
  buyback   expected                        0  observed                        0  pass
  protocol  expected            6940824293003  observed            6940824293003  pass
  referrer  expected                        0  observed                        0  pass
  total     expected           45254174390386  observed           45254174390386  pass
  unknown: rates.waiverBps: The seller's seat time at the moment of the sale could not be reconstructed: whether the router was trusted to name the seller at that block could not be read.
Nothing differs; some fields could not be read.
```

That is the real output from BNB Chain's public node on 30 Dec 2026. The amounts agree to the unit. The
last line is Caliper being honest: this seller had a seat-time discount, and a node that does not keep
old state cannot show how long they had held, so that one input is reported as unknown instead of
assumed. An archive node answers it.

The same trade is recorded in `packages/caliper/fixtures`, so this works with no node at all:

```sh
node packages/caliper/dist/node/cli.js trade packages/caliper/fixtures/trade-set2-sell-sitter.json
```

Rebuild a report you downloaded and compare it with its inputs, offline:

```sh
node packages/caliper/dist/node/cli.js compare report.json inputs.json
```

All commands, and how to use Caliper as a library: [docs/USING.md](docs/USING.md).

## The proofs

Needs [elan](https://github.com/leanprover/elan) (the toolchain is pinned in `proofs/lean-toolchain`; no
outside library) and, for the last step, [Foundry](https://getfoundry.sh).

```sh
proofs/scripts/check.sh --with-forge
```

It builds the proofs, refuses `sorry`, `admit` and new axioms, prints each theorem's axioms, runs three
deliberately false claims that must be rejected, regenerates the vectors, runs them on the real contracts
and writes `proofs/manifest.json`.

Proved, about a model of the rules (`proofs/claims.json` has the exact statements and assumptions):

- the parts of a fee add up to the fee exactly, and each recipient gets its rounded share
- the fee dial and referrals never change what the trader pays
- with any seat-time discount the protocol keeps its 0.25%, rounded down, to within one unit
- the launch surcharge is bounded, never rises, and is zero at expiry
- Rune to coin conversion is exact, and a bridge one unit short is not covered
- no integer overflow within the stated ranges

**Not proved:** that the deployed bytecode computes what the model computes. That link is tested (the
model's vectors run on the real contracts, and swaps recorded from the contracts are checked by the
model), not proved. Also outside the proofs: the Uniswap v4 PoolManager's swap math, other tokens,
Bitcoin custody and the attester. `proofs/claims.json` lists these under `notProved`.

## What still has to be trusted

- Bitcoin custody and the bridge's attester. Custody figures in a BNBench report come from BNBench's own
  tracker and are labelled so; check the custody address on a Bitcoin explorer.
- The Uniswap v4 PoolManager and the Solidity compiler.
- The remaining owner powers each report lists.
- The node you ask. `recheck` exists so that it can be your own.

## Build on it

Caliper's builders are pure functions: the same captured inputs always give the same report and the
same digest. Use them in your own program ([docs/USING.md](docs/USING.md#3-in-your-own-code)). To check
coins of another launchpad, or a new BNBench contract set, add a ruleset:
[docs/ADDING-A-RULESET.md](docs/ADDING-A-RULESET.md). Reports already made keep the ruleset id they were made with.

Everything of ours here is MIT (`LICENSE`). Third-party code and what is derived from it: `NOTICE.md`.

## Not in this repository

BNBench's site, API, indexers and bridge services. Caliper needs none of them: it reads a node and,
for the Bitcoin side, figures that are labelled with where they came from.

Found something wrong? Open an issue with the transaction or coin address and what you expected.
