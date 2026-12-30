# Recorded trades

Every `trade-*.json` here is a `TradeCapture`: the public inputs of one real BNB Smart Chain (chain 56)
transaction, read once from a node with `scripts/capture-trade.mjs` on 2026-12-30 and stored as is. Nothing
in them was edited. The tests in `src/trade.test.ts` rebuild a receipt from each; the cases named
"synthetic" change one field in memory and say which.

They hold receipts, logs, block hashes and, for second-set sells, two contract reads at the block before
the trade (the seller's seat and balance). No balances of today are stored.

| File | Block | Block hash | Transaction | Trade log | What it shows |
| --- | ---: | --- | --- | ---: | --- |
| `trade-set1-buy-surcharge-buyback.json` | 139219413 | `0x1b89082e24368f000b8fdc2b5c29bbb83610669c750789a90f3891db1c7e310e` | `0xee82b958fe55d3dabad4bf64ca190c15d2999ce07a7e0bf8d4ae04345a94c6ee` | 176 | set 1 GOOSE, exactInBuy, 2183 bps, surcharge 2058, buyback |
| `trade-set1-buy.json` | 142215286 | `0x02a76f36f383959b784489c6f1aee24be513d09e7780d8409b51237f64dc9478` | `0xd0ae1adb627e6d1a82ea0df6de79c41b1e11bb4c467cb47e073473505ea5adbf` | 590 | set 1 BNBENCH, exactInBuy, 225 bps |
| `trade-set1-sell-buyback.json` | 142081266 | `0x48834204b41ffeb00c764897ad82a7154b7e84a266c5deb215805e107baa92a2` | `0xc760245b2434a62deb8d5fd299eb4264ce220af70f84e09622ad4247d08fa4e3` | 435 | set 1 OPCAT, exactInSell, 125 bps, buyback |
| `trade-set1-sell.json` | 142252201 | `0x4bde0a35a2517723a0ac5c96e12bdbe6650344b901e24dfee374c00bf7c98e55` | `0x32871318d6ab21e06dd0a7b0547499a89084a552e030c9ff2c7e5d25bee354cf` | 3 | set 1 BNBENCH, exactInSell, 225 bps |
| `trade-set2-buy.json` | 141068856 | `0xc625d0e0aacffe21737bece7f12bd3a0270421815429a137ad57342a345c7c50` | `0x335aee8c8a7d77c65424af5e5acf72a3e9b5e672c738a7582040febb7bcfac93` | 156 | set 2 CAS20, exactInBuy, 225 bps, launchpad buy at launch |
| `trade-set2-sell-buyback.json` | 139724680 | `0x6e4b81b1017f720075307437218aeeff8d59e6ab4a91c75b99097cd93ee51c18` | `0xd5a9e4f45d16a8d634d4c4569b99ae554ec4a6e5c96f30d108e8d656910fd336` | 77 | set 2 FINE, exactInSell, 75 bps, buyback |
| `trade-set2-sell-sitter.json` | 140588582 | `0x7c4cf3987e9ecb4e50450975bc48d2103e9f6acbfc4e1ede5dd3e0fa374d039a` | `0x500c9eedbe97a1c5ff3cf4714ec8719932d54c770168a3aa77684bba3122759d` | 378 | set 2 COOK, exactInSell, 163 bps, seat discount 12 |
| `trade-two-in-one-tx.json` | 141306957 | `0x4d994a0824bde49bb6ac68aed62b2d6bd658dcd2b7903f94e4bcb05c6fd53e52` | `0xfa73f469dc1fda0ce841308d370809fde2ee42792c910c73629a8bfe69bbb7f5` | 83 | set 1 BNBENCH, exactInBuy, 225 bps |
| `trade-two-in-one-tx.json` | 141306957 | `0x4d994a0824bde49bb6ac68aed62b2d6bd658dcd2b7903f94e4bcb05c6fd53e52` | `0xfa73f469dc1fda0ce841308d370809fde2ee42792c910c73629a8bfe69bbb7f5` | 98 | set 1 BNBENCH, exactInBuy, 225 bps |

To read any of them again from your own node:

```
caliper recheck fixtures/<file>.json --rpc <your node>
caliper recheck-trade <transaction> --rpc <an archive node> --deployments contracts/deployments/56.json
```

Mainnet had no trade with a referrer when these were recorded, so the referral cases in the tests are
synthetic: they add a referrer to `trade-set2-buy.json` in memory.
