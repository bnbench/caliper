import { describe, expect, it } from "vitest";
import { nodeWords, scrubAddresses } from "./words.js";

const KEY = "s3cr3tKEY_abcdef0123456789";
// the shape of viem's HttpRequestError and RpcRequestError
const httpError = Object.assign(new Error(`HTTP request failed.\n\nStatus: 429\nURL: https://node.example/v2/${KEY}\nRequest body: {"method":"eth_call"}\n\nDetails: Too Many Requests\nVersion: viem@2`), {
  shortMessage: "HTTP request failed.",
});
const rpcError = new Error(`RPC Request failed.\n\nURL: https://node.example/v2/${KEY}\nRequest body: {"method":"eth_getLogs"}\n\nDetails: Request exceeds defined limit.`);

describe("a node's error in publishable words", () => {
  it("never carries the node's address or its key", () => {
    for (const e of [httpError, rpcError, new Error(`fetch failed for https://node.example/v2/${KEY}`), `wss://node.example/${KEY} closed`]) {
      const w = nodeWords(e, 300);
      expect(w).not.toContain(KEY);
      expect(w).not.toContain("node.example");
      expect(w.length).toBeGreaterThan(5);
    }
    // the unsafe form this replaces did carry it
    expect(String(httpError.message).slice(0, 300)).toContain(KEY);
  });

  it("keeps the short reason", () => {
    expect(nodeWords(httpError)).toBe("HTTP request failed.");
    expect(nodeWords(rpcError)).toBe("RPC Request failed.");
    expect(nodeWords(new Error("fetch failed for https://node.example/v2/x"))).toBe("fetch failed for <node>");
    expect(nodeWords(null)).toBe("null");
  });

  it("replaces every address in a text and leaves the rest", () => {
    expect(scrubAddresses(`a https://x.example/v2/${KEY} b http://y.example:8545 c`)).toBe("a <node> b <node> c");
    expect(scrubAddresses("call reverted: owner on 0x57305a4eedf49d132dba24df0c8023c9e7554642")).toBe("call reverted: owner on 0x57305a4eedf49d132dba24df0c8023c9e7554642");
  });
});
