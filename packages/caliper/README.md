# @bnbench/caliper

Caliper: turn public chain data into a report of separate checks for one coin, one
trade and the coin's Bitcoin side. Read-only. No overall score.

How to use it, step by step, with real output: [docs/USING.md](../../docs/USING.md). Runnable examples: `examples/`.

## Parts

| File | What it does |
| --- | --- |
| `src/types.ts` | The report: checks with a claim, expected and observed raw integers, a result, a method label, sources and freshness |
| `src/capture.ts` | The inputs of a report: receipts, logs, code, reads at one block, the index's figures, the proof manifest |
| `src/rules.ts` | The fee rules of both contract sets, written again from the Solidity. Shares no code with the indexer, the quote helper or the site |
| `src/units.ts` | Rune units to coin units, and the backing arithmetic |
| `src/launch.ts`, `codematch.ts`, `poolid.ts`, `tickmath.ts`, `powers.ts` | Launch, pool and code checks; who can change what |
| `src/trade.ts` | One trade's receipt: expected from the rules, observed from other contracts' logs |
| `src/reserves.ts` | The Bitcoin side |
| `src/proofs.ts` | Which Lean claims apply to this coin, and when they do not |
| `src/report.ts` | The whole report and its digest |
| `src/unsupported.ts` | The answer for any other token |
| `src/general.ts`, `src/selectors.ts`, `src/probe.ts`, `src/node/general.ts` | The general check of any token: observations, function names in code, one simulated trade |
| `src/lab.ts` | The worked example and its altered copies ("Try a mismatch") |
| `src/node/` | Everything that touches a node or a file: capture, proof manifest loader, command line |
| `references.json` | Reference builds of every contract of both sets and the PoolManager (made by `scripts/build-references.mjs`) |
| `fixtures/` | Recorded mainnet coins and trades with their blocks and hashes (`README.md`, `TRADES.md`) |

Every builder is a pure function of one capture: the same capture gives the same report, byte for byte.
`import "@bnbench/caliper"` is safe in a browser; `@bnbench/caliper/node` is not.

## Results and methods

Results: `pass`, `mismatch`, `pending`, `unknown`, `not_applicable`. Anything that could not be read is
`unknown` with the reason. Methods: `onchain`, `code_match`, `model_proved`, `simulated`, `reconciled`.
A check has one method; a report never adds them up.

## Command line

```
pnpm build
node packages/caliper/dist/node/cli.js <command>
```

| Command | Needs | Does |
| --- | --- | --- |
| `report <capture.json>` | a file | Rebuilds a coin report from downloaded inputs |
| `trade <trade-capture.json> [--log N]` | a file | Rebuilds a trade receipt |
| `compare <report.json> <capture.json>` | two files | Rebuilds and compares field by field; exit 1 on any difference |
| `vectors <fees.json>` | a file | Runs the fee rules on the proof vectors |
| `bundle <proofs dir>` | a folder | Checks the proof manifest's digests |
| `recheck <capture.json> --rpc <url>` | a node you choose | Reads the same transactions, code and blocks again and compares |
| `recheck-trade <tx> --rpc <url> --deployments <file> [--log N]` | a node that keeps old state | Builds a trade's receipt from that node alone |

`compare` shows a report follows from its inputs. `recheck` asks your own node whether the inputs are
true. Figures that came from BNBench's index (the Bitcoin side) are listed by `recheck` as not rechecked.

## Tests

```
pnpm test        # no node, no network
proofs/scripts/check.sh --with-forge     # Lean build, axiom audit, vectors, the real contracts
```

The tests rebuild reports from recorded mainnet data and then change one thing at a time: one unit moved
between two recipients, one byte of code, one immutable, a failed read, a reorganised block, a stale
index, a missing manifest.

## Adding a contract set or another launchpad

A ruleset is a pure calculator plus the list of logs it reads. Add the set's addresses to `SetAddresses`,
its reference builds to `scripts/build-references.mjs`, a calculator next to `rules.ts` with its own id
(`<name>@<version>`), and vectors. Reports already made keep the ruleset id they were made with.
