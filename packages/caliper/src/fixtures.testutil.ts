/** Test helper: load a recorded mainnet capture and attach the shared contract code and the reference builds. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeCapture, CoinCapture, ReferenceBuilds } from "./capture.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const json = <T>(p: string): T => JSON.parse(readFileSync(join(root, p), "utf8")) as T;

export const references = (): ReferenceBuilds => json<ReferenceBuilds>("references.json");

export function loadCoin(name: "coin-56-set1-bnbench" | "coin-56-set2-bnbench" | "coin-56-set2-fine"): CoinCapture {
  const c = json<CoinCapture>(`fixtures/${name}.json`);
  const shared = json<CodeCapture[]>("fixtures/contracts-56.json");
  const mine = new Set([c.set.launchpad, c.set.hook, c.set.feeVault, c.set.router, c.set.bridge, c.set.poolManager]);
  return { ...c, code: [...c.code, ...shared.filter((x) => mine.has(x.address))], references: references(), evidence: null };
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
