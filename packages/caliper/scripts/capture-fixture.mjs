#!/usr/bin/env node
/**
 * Records the chain parts of a coin's capture as a fixture (packages/caliper/fixtures/coin-*.json).
 * Public reads only: 3 calls for the launch, 2 for the state, 1 + N for the code.
 *
 *   BSC_RPC_URL=… node scripts/capture-fixture.mjs <deployment.json> <index.json> <out.json> [contracts.json]
 *
 * <index.json> holds `{ coin: IndexCoin, bitcoin: IndexBitcoin }` (what BNBench's own database shows for
 * the coin); the launch transaction hash is taken from it. Run from the built package (dist/ must exist).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, keccak256, stringToHex } from "viem";
import { captureCode, captureLaunch, captureState } from "../dist/node/chain.js";
import { canonicalPretty } from "../dist/canonical.js";

const [, , deploymentFile, indexFile, outFile] = process.argv;
if (!process.env.BSC_RPC_URL || !deploymentFile || !indexFile || !outFile) {
  console.error("usage: BSC_RPC_URL=… capture-fixture.mjs <deployment.json> <index.json> <out.json>");
  process.exit(2);
}
let calls = 0;
const transport = http(process.env.BSC_RPC_URL, { onFetchRequest: () => void calls++ });
const client = createPublicClient({ transport });
const d = JSON.parse(readFileSync(deploymentFile, "utf8"));
const index = JSON.parse(readFileSync(indexFile, "utf8"));
const lc = (s) => s.toLowerCase();
const v2 = index.coin.contractSet === 2;
const part = v2 ? d.v2 : d;
const set = {
  contractSet: index.coin.contractSet,
  launchpad: lc(part.launchpad),
  hook: lc(part.hook),
  feeVault: lc(part.feeVault),
  router: lc(part.router),
  bridge: lc(d.bridge),
  poolManager: lc(d.poolManager),
  btcb: lc(d.btcb),
  startBlock: part.startBlock,
};
const network = { chainId: d.chainId, name: d.chainId === 56 ? "BNB Smart Chain" : `chain ${d.chainId}`, testnet: d.chainId !== 56 };
const token = lc(index.coin.token);

const launch = await captureLaunch(client, { chainId: d.chainId, launchTx: index.coin.launchTx });
// the range of the launchpad's position, from the PoolManager's own ModifyLiquidity log of the launch
const MODIFY = keccak256(stringToHex("ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)"));
const ml = launch.receipt.logs.find((l) => l.address === set.poolManager && l.topics[0] === MODIFY && l.topics[1] === lc(index.coin.poolId));
if (!ml) throw new Error("no ModifyLiquidity log for the coin's pool in the launch transaction");
const int24 = (hex) => {
  const v = Number(BigInt("0x" + hex) & 0xffffffn);
  return v >= 0x800000 ? v - 0x1000000 : v;
};
const tickLower = int24(ml.data.slice(2, 66));
const tickUpper = int24(ml.data.slice(66, 130));
const state = await captureState(client, { network, token, set, poolId: lc(index.coin.poolId), tickLower, tickUpper });
// The set's own contracts are the same for every coin of the set: their code is kept once, in a shared
// file, and read from the chain only when that file does not have the address yet.
const sharedFile = process.argv[5];
const shared = sharedFile && existsSync(sharedFile) ? JSON.parse(readFileSync(sharedFile, "utf8")) : [];
const setAddresses = [set.launchpad, set.hook, set.feeVault, set.router, set.bridge, set.poolManager];
const missing = sharedFile ? setAddresses.filter((a) => !shared.some((c) => c.address === a)) : setAddresses;
const fetched = await captureCode(client, { chainId: d.chainId, addresses: [token, ...missing] });
const code = sharedFile ? fetched.filter((c) => c.address === token) : fetched;
if (sharedFile) {
  const all = [...shared, ...fetched.filter((c) => c.address !== token)].sort((x, y) => (x.address < y.address ? -1 : 1));
  writeFileSync(sharedFile, canonicalPretty(all));
}

const capture = { schema: "caliper-capture/1", network, token, set, launch, code, state, index, capturedAt: state.head.timestamp };
writeFileSync(outFile, canonicalPretty(capture));
console.log(`${outFile}: ${calls} node requests; head ${state.head.blockNumber}; failed reads: ${JSON.stringify(state.failed)}`);
