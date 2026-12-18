import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MODEL,
  MODELS,
  assertDtype,
  getModel,
  vectorModelKey,
} from "./models.js";

describe("model registry", () => {
  it("defaults to the spike's choice: gte-small q8, 384 dims, mean pooling, no prefixes", () => {
    expect(DEFAULT_MODEL.id).toBe("Xenova/gte-small");
    expect(DEFAULT_MODEL.dtype).toBe("q8");
    expect(DEFAULT_MODEL.dim).toBe(384);
    expect(DEFAULT_MODEL.pooling).toBe("mean");
    expect(DEFAULT_MODEL.queryPrefix).toBe("");
    expect(DEFAULT_MODEL.documentPrefix).toBe("");
    expect(DEFAULT_MODEL.maxTokens).toBe(512);
  });

  it("lists the legacy MiniLM model so existing vectors can be described", () => {
    const legacy = getModel("Xenova/all-MiniLM-L6-v2");
    expect(legacy.dim).toBe(384);
    expect(legacy.legacy).toBe(true);
  });

  it("looks models up by id or key", () => {
    expect(getModel("gte-small")).toBe(DEFAULT_MODEL);
    expect(getModel("Xenova/gte-small")).toBe(DEFAULT_MODEL);
  });

  it("throws for an unknown model", () => {
    expect(() => getModel("nope/model")).toThrow(/Unknown embedding model/);
  });

  it("validates dtypes against the model", () => {
    expect(assertDtype(DEFAULT_MODEL, "fp32")).toBe("fp32");
    expect(() => assertDtype(DEFAULT_MODEL, "q4" as never)).toThrow(
      /not supported/,
    );
  });

  it("builds a stable vector model key", () => {
    expect(vectorModelKey(DEFAULT_MODEL, "q8")).toBe("Xenova/gte-small|q8|384");
  });

  it("has unique ids and keys", () => {
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
    expect(new Set(MODELS.map((m) => m.key)).size).toBe(MODELS.length);
  });
});
