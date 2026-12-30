# Using Caliper

This guide is for anyone who wants to use Caliper: to check a coin or a trade yourself, to use the
checks in your own program, or to see how the numbers on a BNBench page can be reproduced without
BNBench. Every output shown here is real, copied from a run on 30 Dec 2026.

- [What Caliper is](#what-caliper-is)
- [Who it is for](#who-it-is-for)
- [Three ways to use it](#three-ways-to-use-it)
- [1. On the website](#1-on-the-website)
- [2. From the command line](#2-from-the-command-line)
- [3. In your own code](#3-in-your-own-code)
- [The general check: any token](#the-general-check-any-token)
- [How to read a result](#how-to-read-a-result)
- [What it covers](#what-it-covers)
- [When something is unknown](#when-something-is-unknown)

## What Caliper is

A caliper is a measuring tool. This one measures a coin against the rules of the contracts that made it.

A launchpad makes promises: the supply is fixed, the liquidity cannot be pulled, a trade's fee is split
in a stated way, each coin is backed by a Rune on Bitcoin. Caliper turns each promise into a separate
check with two numbers, **expected** (what the rules say) and **observed** (what the chain shows), and
says whether they agree. It only reads. It never sends a transaction, asks for a wallet or holds a key.

It does not give a score, a grade or a badge, and it never says what a coin is worth. A report is a
list of checks, each with one label for how it was checked. What could not be read is shown as
`unknown` with the reason, never as a pass.

## Who it is for

| You are | You can |
| --- | --- |
| A trader | Paste a coin's address and see its launch terms, who can still change what, and the Bitcoin side. Paste a trade and see where its fee went, to the smallest unit |
| A coin's creator | Show buyers a report they can rebuild themselves instead of asking them to trust a page |
| A developer of a bot, wallet or dashboard | Compute the exact fee of a BNBench trade before or after it happens, or build receipts from your own node |
| An auditor or a sceptic | Rebuild any report offline from its inputs, read the inputs again from your own node, and run the proofs |
| Another launchpad | Add your own rules and get the same kind of report for your coins ([ADDING-A-RULESET.md](ADDING-A-RULESET.md)) |

## Three ways to use it

| Way | Needs | Good for |
| --- | --- | --- |
| The website | A browser | Looking at one coin or one trade |
| The command line | Node 22, pnpm | Checking a report without trusting the site that served it |
| The library | Node 22, or a browser for the pure part | Using the checks in your own program |

## 1. On the website

Caliper is live at <https://bnbench.fun/caliper>, and on the testnet site at
<https://testnet.bnbench.fun/caliper>.

1. Paste a coin's contract address. A coin launched on a BNBench pool gets the full report. Any other
   token on BNB Smart Chain gets [the general check](#the-general-check-any-token): who controls it,
   what its code can do, one simulated buy and sell, and where its liquidity sits.
2. Open **Check a trade** and paste a transaction hash to see that trade's fee, line by line.
3. **Download JSON** saves the report exactly as it was served. **Download inputs** saves everything the
   report was computed from. With those two files you can leave the site and check its work
   (next section).
4. **Try a mismatch** (<https://bnbench.fun/caliper/lab>) lets you change one number in a worked
   example and watch which checks fail.

The same data is served as JSON under `https://bnbench.fun`. These are read-only and limited per visitor:

| Address | Gives |
| --- | --- |
| `/v1/caliper/<token>` | A coin's report; for a token outside BNBench, the general check under `general` |
| `/v1/caliper/<token>/capture` | The inputs of that report, or of that general check |
| `/v1/caliper/<token>/trade/<tx>?logIndex=<n>` | One trade's receipt (`logIndex` only when a transaction holds several trades) |
| `/v1/caliper/<token>/trade/<tx>/capture` | The inputs of that receipt |
| `/v1/caliper/rules/<ruleset id>` | The rules a report was made with |

## 2. From the command line

### Install

```sh
git clone https://github.com/bnbench/caliper
cd caliper
pnpm install
pnpm build
alias caliper='node packages/caliper/dist/node/cli.js'
```

That is enough for the library and the command. Add `--recurse-submodules` to the clone only if you
also want to run the contract tests or the proofs.

Nothing here needs a key, a wallet or a paid node.

### Check that a report follows from its inputs

Download a report and its inputs (from the buttons on a report page, or directly):

```sh
TOKEN=0x1168c69d4c7e961af6d22c63205088c02323c0be
curl -s https://bnbench.fun/v1/caliper/$TOKEN -o report.json
curl -s https://bnbench.fun/v1/caliper/$TOKEN/capture -o capture.json
caliper compare report.json capture.json
```

```
The report follows from the inputs: digest 0xb634facf9006a94cccf84b5d2693b47dc248da17a6945b7a5bcc8454cfe5a23c.
This shows the report was computed from these inputs. It does not show the inputs are true: run `recheck` against your own node for that.
```

`compare` rebuilds the report on your machine, with no network, and compares it field by field. If
anyone changed a number in the report, it lists the fields that differ and exits with 1.

### Check that the inputs are true

`compare` cannot tell whether the inputs were made up. A node you choose can:

```sh
caliper recheck capture.json --rpc https://bsc-dataseed.bnbchain.org
```

```
same       launch: receipt and every log of 0xab24d0edb8b0c728a822b3b00fb917f75db69e91f03b5d09f7bcaf28788d0f34
same       launch: transaction sender, target, input and value
same       launch: block 139174287 is still 0x9b3ea68271f4a96e95cd3d9530610fc0d28aab854e27383125f58f3fb8a6611e
same       code of 0x1168c69d4c7e961af6d22c63205088c02323c0be (today's code against the captured code)
...
not rechecked  current balances and settings: they were read at block 142369325; a newer block may differ, rebuild a fresh report to compare
not rechecked  the Bitcoin side (custody units, Rune id, in-flight crossings): these came from BNBench's own index; check the custody address on a Bitcoin explorer
Everything rechecked matches this node.
```

It reads the same transactions, code and blocks again and says what it could not recheck. Use your own
node, or any public one you trust more than the site.

### Check one trade from your node alone

No file from BNBench is involved here: only a transaction hash, a node, and the list of BNBench's
contract addresses that ships in this repository.

```sh
caliper recheck-trade 0x500c9eedbe97a1c5ff3cf4714ec8719932d54c770168a3aa77684bba3122759d \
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

The amounts are in the quote token's smallest unit. The last line is explained under
[When something is unknown](#when-something-is-unknown). If a transaction holds several trades, add
`--log <n>` with the log index of the one you mean; without it Caliper lists them and asks.

### All commands

| Command | Needs | Does |
| --- | --- | --- |
| `caliper report <capture.json>` | A file | Rebuilds a coin report from downloaded inputs and prints it |
| `caliper trade <trade-capture.json> [--log N]` | A file | Rebuilds a trade receipt and prints it |
| `caliper compare <report.json> <capture.json>` | Two files | Rebuilds and compares; exit 1 on any difference |
| `caliper recheck <capture.json> --rpc <url>` | A node | Reads the inputs again from your node and compares |
| `caliper recheck-trade <tx> --rpc <url> --deployments <file> [--log N]` | A node | Builds a trade's receipt from your node alone |
| `caliper check <token> --rpc <url> [--out f] [--capture f]` | A node | The general check of any token, from your node alone |
| `caliper general <general-capture.json>` | A file | Rebuilds a general check from its inputs, offline |
| `caliper vectors <fees.json>` | A file | Runs the fee rules on the proofs' published cases |
| `caliper bundle <proofs dir>` | A folder | Checks that the proof files are the ones the manifest lists |

Recorded mainnet trades to try the offline commands on are in `packages/caliper/fixtures`
(`TRADES.md` lists them), for example:

```sh
caliper trade packages/caliper/fixtures/trade-set1-buy.json
```

## 3. In your own code

The library has two entry points:

| Import | Contains | Runs in |
| --- | --- | --- |
| `@bnbench/caliper` | The fee rules, the report and receipt builders, the types. Pure functions, no network | Node and browsers |
| `@bnbench/caliper/node` | Reading from a node (through [viem](https://viem.sh)), loading the proof manifest and reference builds | Node |

It is not on npm yet. Build it from a clone (see [Install](#install)), then add it to your project by
path:

```sh
npm install /path/to/caliper/packages/caliper
```

Four runnable examples are in `packages/caliper/examples`. Run them from the repository after
`pnpm build`.

### Compute where a fee goes

`examples/fee-split.mjs`. Pure arithmetic, the same integers the contracts compute:

```js
import { allocateV2, feeOn, totalBps } from "@bnbench/caliper";

const paid = 1_000_000n; // what the buyer pays, in the quote token's smallest unit
const rate = totalBps({ creatorFeeBps: 100n, waiverBps: 0n, sniperBps: 0n });
const fee = feeOn("exactInBuy", paid, rate);
const split = allocateV2({ fee, totalBps: rate, sniperBps: 0n, buybackShareBps: 4_000n, referralShareBps: 3_000n, hasReferrer: true });
```

```
rate      125 bps
fee       12500
creator   6000
buyback   4000
protocol  1750
referrer  750
adds up   true
```

All amounts are `bigint` in the smallest unit. Rates are in basis points (100 = 1%). `allocateV1` is
the same for the first contract set. `sniperBps` and `sitterWaiverBps` compute the launch surcharge and
the seat-time discount.

### Build a receipt from recorded inputs

`examples/receipt-offline.mjs`. A trade capture is a transaction's receipt, logs and block as a node
returned them. `buildTradeReceipt` is a pure function of it:

```js
import { buildTradeReceipt, digestOf } from "@bnbench/caliper";

const receipt = buildTradeReceipt(capture);
for (const row of receipt.rows) console.log(row.destination, row.expected?.raw, row.observed?.raw, row.result);
console.log(digestOf(receipt));
```

```
Sell of COOK, transaction 0x500c9eedbe97a1c5ff3cf4714ec8719932d54c770168a3aa77684bba3122759d, block 140588582
  creator   expected   38313350097383  observed   38313350097383  pass
  buyback   expected                0  observed                0  pass
  protocol  expected    6940824293003  observed    6940824293003  pass
  referrer  expected                0  observed                0  pass
  total     expected   45254174390386  observed   45254174390386  pass
digest 0x776e1d363f869081c20c8d500f0b561eb46d050cec0b0e1c316f52409a9b096d
```

### Build a receipt from your own node

`examples/receipt-from-node.mjs <transaction hash> [node url]`:

```js
import { createPublicClient, http } from "viem";
import { buildTradeReceipt, listTrades } from "@bnbench/caliper";
import { captureTrade, chainPoolLookup, networkOf, setsFromDeployment } from "@bnbench/caliper/node";

const sets = setsFromDeployment(deployment); // contracts/deployments/56.json
const client = createPublicClient({ transport: http(rpc) });
const capture = await captureTrade(client, { network: networkOf(56), txHash, sets, pool: chainPoolLookup(client, sets) });
for (const trade of listTrades(capture)) {
  const receipt = buildTradeReceipt(capture, trade.logIndex);
}
```

```
Buy of BNBENCH (log 590), block 142215286
  creator   expected   28460535112762  observed   28460535112762  pass
  buyback   expected                0  observed                0  pass
  protocol  expected    3557566889095  observed    3557566889095  pass
  referrer  expected                0  observed                0  pass
  total     expected   32018102001857  observed   32018102001857  pass
  every check passed
```

Capturing is the only step that touches a node. Keep the capture and you can rebuild the same receipt,
with the same digest, at any time.

### Build a whole coin report

`examples/coin-report-offline.mjs`. `buildReport` takes a coin capture: the launch transaction, the
code at each contract's address, contract reads at one block, the figures for the Bitcoin side, the
reference builds and the proof manifest.

```js
import { buildReport } from "@bnbench/caliper";
import { loadEvidence, loadReferences } from "@bnbench/caliper/node";

const report = buildReport({ ...coin, code, references: loadReferences(), evidence: loadEvidence("proofs") });
```

```
BNBENCH on BNB Smart Chain, contract set 2, rules bnbench-set2@1
    7  identity / code_match / pass
    4  identity / onchain / pass
    2  launch / code_match / pass
   22  launch / onchain / pass
   15  proofs / model_proved / pass
    6  reserves / onchain / pass
    5  reserves / reconciled / pass
    1  trade / onchain / pass
    1  trade / reconciled / pass
digest 0x70777fabd36e44733428128d5a28cd2c9ebfa0b1c0f10ccaddb53e4d2c97d508
```

To capture a coin from a node yourself, see `captureLaunch`, `captureCode` and `captureState` in
`packages/caliper/src/node/chain.ts`, and `scripts/capture-fixture.mjs` for how they are put together.

## The general check: any token

A coin launched on BNBench can be checked against the terms it was launched with. A token from
anywhere else has no such terms, so Caliper cannot say whether it "matches". What it can do is read
what the chain shows about any token and say it plainly. That is the general check.

```sh
caliper check 0xA57ac35CE91Ee92CaEfAA8dc04140C8e232c2E50 --rpc https://bsc-dataseed.bnbchain.org
```

```
Pitbull (PIT)  0xa57ac35ce91ee92caefaa8dc04140c8e232c2e50
BNB Smart Chain, block 142373418. Observations only: nothing here is a verdict, and there is no score.

IDENTITY
  no       Can the code behind this address be replaced?
           The address is not one of the proxy kinds Caliper knows, and its code has no upgrade function by a known name.
  no       Does one address own the token?
           The owner is the zero or dead address, so nobody can use owner-only functions.

POWERS
  no       Can new coins be created?
           None of the 5 function names Caliper knows for this is in the code.
  no       Can transfers be paused?
           None of the 6 function names Caliper knows for this is in the code.
  no       Is there a switch for trading?
           None of the 8 function names Caliper knows for this is in the code.
  no       Can an address be blocked?
           None of the 27 function names Caliper knows for this is in the code.
  yes      Can the fee on transfers be changed?
           The code has a function by this name: setTaxFeePercent(uint256), setLiquidityFeePercent(uint256).
  yes      Can limits per trade or per wallet be set?
           The code has a function by this name: setMaxTxPercent(uint256).

TRADING
  yes      Is there a pool to trade it in?
           PancakeSwap V2 has a pool for it against WBNB.
  yes      Did a small test buy go through?  [simulated]
           The buy went through.
  yes      Does a buy lose part on the way?  [simulated]
           3.99% less arrived than the pool quoted.
  yes      Did a transfer between two wallets go through?  [simulated]
           The transfer went through, and 3.99% less arrived than was sent.
  yes      Did the test sell go through?  [simulated]
           The sell went through.
  yes      Does a sell lose part on the way?  [simulated]
           3.99% less arrived than the pool quoted.

LIQUIDITY
  no       Is the pool's liquidity token burned?
           0% of the pool's liquidity tokens sit at the dead or zero address, where nobody can withdraw them.
  no       Is the pool's liquidity token held by a known locker?
           None of the pool's liquidity tokens is held by a locker Caliper knows.

NOT CHECKED
  - Who holds the coins. A list of holders cannot be read from a node; it needs an index of every transfer.
  - Whether the source code is published and matches the code at the address.
  - What the functions found in the code do, and who may call them. Only their names were matched.
  - Rules written inside the transfer function under no name of their own: a tax, a limit or a block can live there.
  - Pools on other exchanges, PancakeSwap V3 pools and bonding curves. Only the V2 pools named here were read and traded through.
  - Other wallets, other trade sizes and later blocks. The simulated trade is one small trade from one new contract at one block.
  - When a locker releases liquidity tokens, and who can withdraw them then.

digest 0xffd834cab66d94fc6723a5dd689c49a12a907cc98944d81d74bbbf7095961a1b
```

Sixteen questions, always the same ones, in four groups:

| Group | What is read | How |
| --- | --- | --- |
| Identity | The owner the token names; whether the code behind the address can be replaced (EIP-1967 proxy slots, EIP-1167 copies, upgrade functions) | `onchain` |
| Powers | Function names in the code for creating coins, pausing, a trading switch, blocking addresses, changing a fee, setting limits | `onchain` |
| Trading | The PancakeSwap V2 pool; one buy of 0.005 BNB, a transfer of a quarter of it to a fresh address, a sell of the rest; how much less arrived than the pool quoted | `simulated` |
| Liquidity | The share of the pool's liquidity token at the dead and zero addresses, and in a known locker | `onchain` |

Each answer is `yes`, `no`, `partly`, `unknown` or `not_applicable`, with a sentence, the values read,
a `scope` saying what the answer does not show, and its sources. `look: true` marks an answer a reader
usually wants to know about. It is not a verdict: Cake has an owner and a mint function, and USDC is
an upgradeable proxy.

**How the trade is simulated.** Caliper asks the node for one `eth_call` with a *state override*: for
that one call, the code of a small contract
([`contracts/src/caliper/TradeProbe.sol`](../contracts/src/caliper/TradeProbe.sol)) is laid over an
unused address and given 0.005 BNB. It buys through the router, transfers, approves and sells, and
returns what happened at each step, including the token's own revert text. The node throws the call
away. The probe is never deployed, nothing is sent, and no key is involved. Its behaviour on tokens
with a known tax, a blocked sale and a blocked transfer is tested in
`contracts/test/caliper/CaliperProbe.t.sol`.

**What it does not show.** Every report lists this, and it matters more than the answers:

- Names were matched, not behaviour. A function found may be harmless; a tax, a limit or a block can
  live inside the transfer function under no name at all.
- One small trade from one new contract at one block. A token can treat wallets, other addresses,
  larger trades or later blocks differently, and an owner may change the rules afterwards.
- Holders, published source code, other exchanges, PancakeSwap V3 pools, bonding curves and unlock
  dates are not read.

There is no score, and nothing here is proved. `unknown` means a read failed, never "no".

In your own code (`examples/general-check.mjs`):

```js
import { createPublicClient, http } from "viem";
import { buildGeneral } from "@bnbench/caliper";
import { captureGeneral, networkOf } from "@bnbench/caliper/node";

const client = createPublicClient({ transport: http("https://bsc-dataseed.bnbchain.org") });
const capture = await captureGeneral(client, { network: networkOf(56), token });
const report = buildGeneral(capture); // a pure function: the same capture gives the same digest
```

A capture costs 5 node calls for a token with no pool, 7 with one, and up to 9 for a proxy. Keep the
capture (`--capture file.json`) and `caliper general file.json` rebuilds the same answers offline. The
node must allow state overrides in `eth_call`; BNB Chain's public nodes do.

## How to read a result

Every check has the same fields (`packages/caliper/src/types.ts`):

| Field | Meaning |
| --- | --- |
| `id` | A stable name, such as `launch.pool_id`. Never reused for another claim |
| `claim` | The promise being checked, in plain English |
| `expected`, `observed` | The two values, as raw integers, hashes or addresses |
| `difference` | Observed minus expected, for amounts |
| `result` | One of the five below |
| `method` | One of the five below |
| `reason`, `reasonCode` | Why the result is not a pass |
| `assumptions`, `scope` | What must hold for the result to mean what the claim says, and what the check does not cover |
| `sources` | The transactions, blocks, contracts and files the values came from |
| `freshness` | The block, and how old the data was |
| `inputsHash` | A fingerprint of the inputs this check used |

Results:

| Result | Means |
| --- | --- |
| `pass` | Expected and observed agree |
| `mismatch` | They differ. Look at `difference` and `sources` |
| `pending` | Something that takes time has not finished, such as a Rune still being registered |
| `unknown` | An input could not be read. The reason says which |
| `not_applicable` | The check does not apply to this coin, such as the check of the creator's first buy when the launch had none |

Methods, which say how strong a pass is:

| Method | Means |
| --- | --- |
| `onchain` | A receipt, log, read or balance at a named block |
| `code_match` | The deployed code equals a build of this repository, with immutable values computed and compared |
| `model_proved` | A Lean theorem about a model of the rule. It is applied to a coin only when that coin's code matched |
| `simulated` | A test or a local model |
| `reconciled` | Two separately obtained quantities agree |

A report's `digest` is the sha256 of its canonical JSON. Two reports with the same digest are the same
report. The digest names the contents; it does not vouch for the inputs.

## What it covers

| Coin | Result |
| --- | --- |
| Launched on a BNBench pool, first or second contract set | The full report |
| Any other token on BNB Smart Chain | [The general check](#the-general-check-any-token): observations and one simulated trade. No launch terms exist to check it against, so nothing passes or fails |
| An address with no code | "Unsupported contract", with the reason |

The proofs cover a model of the fee and unit arithmetic, not the deployed bytecode. That link is tested
on the real contracts, not proved. The README lists what still has to be trusted: Bitcoin custody and
the bridge's attester, the Uniswap v4 PoolManager, the compiler, the remaining owner powers, and the
node you ask.

To get full reports for another launchpad's coins, that launchpad's rules have to be written as a
ruleset: [ADDING-A-RULESET.md](ADDING-A-RULESET.md).

## When something is unknown

`unknown` is an honest answer, and the reason tells you what to do about it.

| You see | Why | What to do |
| --- | --- | --- |
| A seat-time discount or a referrer's share is unknown | Those are read at the block of the trade. Most public nodes do not keep old state | Use an archive node as `--rpc` |
| A launch could not be read | The node no longer returns old transactions | Use a node that does. BNB Chain's own `bsc-dataseed.bnbchain.org` returned every one we tried |
| The transaction holds several trades | One swap can pass through more than one BNBench pool | Add `--log <n>` |
| The Bitcoin side is "not rechecked" | Those figures came from BNBench's own tracker of its Runes | Look up the custody address on a Bitcoin explorer |
| "Unsupported contract" | The token was not launched on a BNBench pool Caliper has rules for | Nothing to check it against; see [What it covers](#what-it-covers) |

Found a result you think is wrong? Open an issue at <https://github.com/bnbench/caliper/issues> with the
coin address or transaction hash and what you expected.
