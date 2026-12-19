import { describe, expect, it } from "bun:test";
import {
  KEYWORD_LED_WEIGHT,
  fusionWeights,
  isErrorLine,
  isIdentifierQuery,
  isKeywordQuery,
} from "./fusion.js";
import { rrf } from "./rrf.js";

describe("isIdentifierQuery", () => {
  it.each([
    ["buildInvoiceBatch bug", true],
    ["invoice_batch_window how it works", true],
    ["where is svc/ledger/sync.ts used", true],
    ["config.yaml loader", true],
    ["Foo::bar resolution", true],
    ["JSONDecodeError on startup", true],
    ["ENOENT when reading the cache", true],
    ["why do we group invoices by customer account", false],
    ["make searches ignore accents in product names", false],
    ["bills bundled by client prior to producing documents", false],
  ])("%p → %p", (q, expected) => {
    expect(isIdentifierQuery(q)).toBe(expected);
  });
});

describe("isErrorLine", () => {
  it.each([
    ["ls: cannot access foo: No such file or directory", true],
    ["Cannot find module jsonwebtoken", true],
    ["MCP error - : Request timed out", true],
    ["connection refused on port 5432", true],
    ["unexpected EOF while looking for matching quote", true],
    ["how long do we wait for late usage before closing a batch", false],
    ["avoid duplicate token grant calls when many requests refresh", false],
  ])("%p → %p", (q, expected) => {
    expect(isErrorLine(q)).toBe(expected);
  });
});

describe("fusionWeights", () => {
  it("returns positional [vector, keyword, entity] weights", () => {
    expect(fusionWeights("group invoices per tenant")).toEqual([1, 1, 1]);
    expect(fusionWeights("buildInvoiceBatch bug")).toEqual([
      1,
      KEYWORD_LED_WEIGHT,
      1,
    ]);
    expect(isKeywordQuery("TypeError: x is undefined")).toBe(true);
  });

  it("lets the keyword ranking lead identifier queries, vector-only hits after", () => {
    const vector = ["v1", "v2", "k3"];
    const keyword = ["k1", "k2", "k3"];
    const fused = rrf([vector, keyword, []], {
      weights: fusionWeights("reconcileLedgerBatch failed"),
    }).map((f) => f.id);
    // k1 50/61 > k3 (50+1)/63 > k2 50/62: keyword order, nudged by vectors
    expect(fused.slice(0, 3)).toEqual(["k1", "k3", "k2"]);
    expect(fused.slice(3)).toEqual(["v1", "v2"]);
  });

  it("is plain RRF for prose queries", () => {
    const fused = rrf([["a", "b"], ["b", "c"], []], {
      weights: fusionWeights("why we group invoices"),
    }).map((f) => f.id);
    expect(fused[0]).toBe("b");
  });
});
