# Recorded launches

Real BNB Smart Chain mainnet (chain id 56) captures of three BNBench launches, recorded on
2026-12-30. They are the inputs of `src/launch.test.ts`, `src/codematch.test.ts` and
`src/poolid.test.ts`, which run offline. Nothing in these files was written by hand or adjusted.

The trade receipts in this folder (`trade-*.json`) are described in `TRADES.md`.

## Files

| File | What it is |
| --- | --- |
| `coin-56-set1-bnbench.json` | The official `$BNBENCH`, first contract set |
| `coin-56-set2-bnbench.json` | Another coin with the ticker `BNBENCH`, second contract set |
| `coin-56-set2-fine.json` | `I'm Fine` (`FINE`), second contract set, launched through the Satoshi flow |
| `contracts-56.json` | Runtime code of the ten shared contracts, read once |

A coin file has the shape of `CoinCapture` (`src/capture.ts`) without `references` and `evidence`, and with
only the token's own code in `code`. The test loader (`src/fixtures.testutil.ts`) adds the shared contracts'
code from `contracts-56.json` and the reference builds from `../references.json`.

Each coin file holds three kinds of data, kept apart:

- `launch`: the launch transaction, its receipt with every log, and the block the node returned for that
  block number at capture time.
- `state` and `code`: contract reads and runtime code at one head block (`state.head`), read in one
  Multicall3 call pinned to that block.
- `index`: what BNBench's own database and public API showed for the coin at that moment. This is the claim
  the checks test; it is not evidence.

## 1. Official $BNBENCH, set 1

| | |
| --- | --- |
| Token | `0x1168c69d4c7e961af6d22c63205088c02323c0be` |
| Launch transaction | `0xab24d0edb8b0c728a822b3b00fb917f75db69e91f03b5d09f7bcaf28788d0f34` |
| Launch block | 139174287, hash `0x9b3ea68271f4a96e95cd3d9530610fc0d28aab854e27383125f58f3fb8a6611e`, time 1797195663 |
| Sent by | `0xa3d75df0cae7ac8af0ac95984e0df1ba2dc2949e` to the set-1 router `0xf6e1c14dc5d6194975d4d403a4b321e4663a198c` (`createTokenWithBNB`), value 54553234526480341 wei |
| Pool id | `0xbe196bb77e90061080b6db29df724ec509c20a2f2adb5d8aa04de93c6e84dd78` |
| Terms | creator fee 200 bps, protocol fee 25 bps, no anti-sniper surcharge, no buyback, opening tick -237800 |
| Rune | 980038:1329 |
| State and code read at | block 142339862, hash `0xce8c477d954e44bb0a4921ebb348795f31606cb5cc24f7ec4674bcc0330f3ab6`, time 1798621146 |

Logs of the launch transaction (the receipt holds logs 89 to 109; 89 to 94 are the router's BNB to BTCB swap):

| Log | Contract | Event |
| --- | --- | --- |
| 95 | token | `Transfer` from zero to the launchpad, 10^27 |
| 96 | fee vault | `TokenRegistered` |
| 97 | launchpad | `TokenCreated` |
| 98 | hook | `PoolRegistered` |
| 99 | PoolManager | `Initialize` |
| 100 | launchpad | `PoolCreated` |
| 101 | PoolManager | `ModifyLiquidity`, liquidity 6862727917691559853454, ticks -237800 to 887200 |
| 102 | token | `Transfer` launchpad to PoolManager, 999999999999999999999892970 |
| 103 to 109 | | the creator's buy in the same transaction (fee claim mint, `Accrued`, `Swap`, `Trade`, BTCB in, token out) |

Supply minus the deposit is 107030 raw units, which the launchpad still held at the head block.

## 2. A second coin called BNBENCH, set 2

Chosen because it has the same ticker as the official coin on another contract set.

| | |
| --- | --- |
| Token | `0x3b77a044ecc183ee3b0a247efade27896e4f26ec` |
| Launch transaction | `0x710b3f82d42b8988fbf68f04b9e16745278438af80b264c5e500967523cca781` |
| Launch block | 140231124, hash `0x589147db559d344fe7c17e42eaa312e53bec3cbdd4da3b54ad69d789f69fbb24`, time 1797671622 |
| Sent by | `0xc5d0ea863e59ef528cbedbad377e28960ab3b9a5` to the set-2 router `0x6cfd6a90135cf7575e5c9532b0d307fd0682aff2`, value 452253419405583792 wei |
| Pool id | `0x04bfda471af58d41935820721a1c77fb1ceabaec83548e03a0e1e36f36346d4b` |
| Terms | creator fee 100 bps, protocol fee 25 bps, surcharge 2500 bps over 300 s, sitter discount 5000 bps, no buyback, quote BTCB, opening tick -217000 |
| Rune | 980775:1833 |
| State and code read at | block 142339864, hash `0x3a41b063ea747dc049243040b03de3fbebd02acb0211fbcbee5dde3ab366283b`, time 1798621147 |

Logs 466 to 487: 472 mint, 473 `TokenCreated`, 474 fee vault `TokenRegistered`, 475 hook `PoolRegistered`,
476 `Initialize`, 477 `PoolCreated`, 478 `ModifyLiquidity` (liquidity 19415137043526686906818), 479 deposit of
999999999999999999999978355, 480 to 487 the creator's buy.

## 3. I'm Fine (FINE), set 2

| | |
| --- | --- |
| Token | `0x3efb82b95c725416f6d416253caa6f0403a72a27` |
| Launch transaction | `0x9abd76d71984373b1a2e328f2318c4bb618d25fe8e9f3a36dbd350893397c262` |
| Launch block | 139724451, hash `0xf15f431b6cdf6149e487a68e372062a86bbb312e94fc3a0c06fb47a141bd36bf`, time 1797443521 |
| Sent by | `0x1dd80f4d9b453933a1c65b76d550f77361b794f2` straight to the set-2 launchpad `0x2b4fc9163fef6213ee4d935f9a4633cf09f6a90b` (`createToken`), value 2536835633967516 wei |
| Pool id | `0x4ee9e17ba5ce501a259e4ab840399d1d381ea65c3b9fe1bcba15b8155a31a445` |
| Terms | creator fee 50 bps, protocol fee 25 bps, buyback share 10000 bps, quote BTCB, opening tick -217000 |
| Rune | 980446:1338 |
| State and code read at | block 142339865, hash `0x635d085fe4b9f745f5cbab6d5e68e825307b3cd3208b976616f58e9a0303b17f`, time 1798621147 |

Logs 546 to 553: 546 mint, 547 `TokenCreated`, 548 fee vault `TokenRegistered`, 549 hook `PoolRegistered`,
550 `Initialize`, 551 `PoolCreated`, 552 `ModifyLiquidity`, 553 deposit of 999999999999999999999978355.
No buy in the launch transaction. The index lists it as a Satoshi launch.

## Shared contracts (`contracts-56.json`)

Runtime code read with `eth_getCode` at the head blocks above.

| Contract | Address | Bytes |
| --- | --- | --- |
| Uniswap v4 PoolManager | `0x28e2ea090877bf75740558f6bfb36a5ffee9e9df` | 24009 |
| Bridge (both sets) | `0x903cadd012bb5e90b4ec159658588246a9cbf52c` | 7979 |
| Set 1 launchpad | `0x7d1757654bef45876ab2005db83dba5247a1731c` | 18913 |
| Set 1 hook | `0x77ef56e15779fad2e25150251eb38368cd5328cc` | 10382 |
| Set 1 fee vault | `0xa62ea8bae6aa56d333bfd6ea55f9e6fedcaa4799` | 5610 |
| Set 1 router | `0xf6e1c14dc5d6194975d4d403a4b321e4663a198c` | 10389 |
| Set 2 launchpad | `0x2b4fc9163fef6213ee4d935f9a4633cf09f6a90b` | 21428 |
| Set 2 hook | `0x57227b23eba51c3e328071fbf6c2ebc951e96acc` | 13103 |
| Set 2 fee vault | `0x76de9b2d68f4d24315f6913daabdaf2af05dcaec` | 6130 |
| Set 2 router | `0x6cfd6a90135cf7575e5c9532b0d307fd0682aff2` | 16362 |

## The Bitcoin side of `index`

`index.bitcoin` was taken from the public `/v1/reserves` answer and the indexer's own tables at the same
moment: Bitcoin tip 982283 (`00000000000000000001a4978742671a41e4577ed4260e773e71162a876653c2`), BSC indexer
cursor 142339768, 61 custody outputs, explorer check "match" against mempool.space and blockstream.info. None
of the three coins had a withdrawal or deposit in flight. The launch checks do not use this part.

## How they were recorded

```
BSC_RPC_URL=... node scripts/capture-fixture.mjs <deployment.json> <index.json> <out.json> [contracts.json]
```

The script calls `captureLaunch`, `captureCode` and `captureState` from `src/node/chain.ts`, the same
functions the service uses. The three captures cost 31 node requests in total (13, 11 and 7: the shared
contracts' code is read once). No read failed (`state.failed` is empty in all three).

Recording a new fixture needs a node URL in the environment. Running the tests needs nothing.
