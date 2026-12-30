# Third-party code

This repository's own files are under the MIT licence (`LICENSE`). It also refers to, or holds data
derived from, code that is not ours:

| What | Where | Licence |
| --- | --- | --- |
| Uniswap v4-core | `contracts/lib/v4-core` (git submodule, not copied) | BUSL-1.1 for the core contracts, MIT for others; see its `licenses/` folder |
| OpenZeppelin Contracts | `contracts/lib/openzeppelin-contracts` (git submodule) | MIT |
| forge-std | `contracts/lib/forge-std` (git submodule) | MIT or Apache-2.0 |

`packages/caliper/references.json` holds runtime bytecode that the compiler produced from these sources
(with immutable slots zeroed), including the Uniswap v4 PoolManager's. It is there to be compared with
code already deployed on chain. Using it does not change the licence of the sources it was compiled from.
