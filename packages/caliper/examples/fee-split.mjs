// Where does the fee of one trade go? Pure arithmetic: no node, no network.
//
//   node packages/caliper/examples/fee-split.mjs
//
// The numbers are the worked example of the docs: a buy of 1,000,000 units on a second-set pool with a
// 1% creator fee, 40% of the creator's part set aside for buyback, and a referrer.
import { allocateV2, feeOn, totalBps } from "@bnbench/caliper";

const paid = 1_000_000n; // what the buyer pays, in the quote token's smallest unit

// 1. The rate: creator's fee + the protocol's 0.25% + any launch surcharge (none here).
const rate = totalBps({ creatorFeeBps: 100n, waiverBps: 0n, sniperBps: 0n });

// 2. The fee. "exactInBuy": the buyer named what they pay, so the fee is a share of it, rounded up.
const fee = feeOn("exactInBuy", paid, rate);

// 3. Who gets what.
const split = allocateV2({ fee, totalBps: rate, sniperBps: 0n, buybackShareBps: 4_000n, referralShareBps: 3_000n, hasReferrer: true });

console.log(`rate      ${rate} bps`);
console.log(`fee       ${fee}`);
console.log(`creator   ${split.creator}`);
console.log(`buyback   ${split.buyback}`);
console.log(`protocol  ${split.protocolNet}`);
console.log(`referrer  ${split.referral}`);
console.log(`adds up   ${split.creator + split.buyback + split.protocolNet + split.referral === fee}`);
