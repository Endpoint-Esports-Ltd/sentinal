import { describe, expect, it } from "bun:test";
import { createFakeTransformers } from "../../../src/retrieval/__fixtures__/fake-transformers.js";
import type { TransformersModule } from "../../../src/memory/native-deps.js";
import type { EvalObservation } from "../types.js";
import { createLegacyAdapter, legacyFtsQuery } from "./local-legacy.js";

const DAY = 86_400_000;
const NOW = 200 * DAY;
const obs = (
  id: number,
  title: string,
  content: string,
  timestamp = NOW - id * DAY,
): EvalObservation => ({
  id,
  type: "decision",
  title,
  content,
  filePaths: [],
  tags: ["billing"],
  timestamp,
});

const corpus = [
  obs(
    1,
    "Invoice batching",
    "Invoices are grouped per tenant before rendering",
  ),
  obs(2, "Thumbnail sizes", "Three thumbnail sizes are rendered on upload"),
  obs(3, "Ledger cursor", "The ledger sync walks a cursor table"),
];

const fakeV2 = async () =>
  createFakeTransformers() as unknown as TransformersModule;

describe("local-legacy adapter (pre-Phase-10 pipeline)", () => {
  it("builds the old AND-of-quoted-terms MATCH string", () => {
    expect(legacyFtsQuery(`how does "ledger" sync`)).toBe(
      '"how" "does" "ledger" "sync"',
    );
  });

  it("FTS-only: a paraphrase with extra words finds nothing (the AND bug)", async () => {
    const a = createLegacyAdapter({ vectors: false });
    await a.index(corpus);
    expect(
      await a.search("how are invoices grouped for each tenant", 10),
    ).toEqual([]);
    expect(await a.search("invoices tenant", 10)).toEqual([1]);
    await a.close?.();
  });

  it("with vectors: every field is embedded and paraphrases return results", async () => {
    const fake = createFakeTransformers();
    const a = createLegacyAdapter({
      loader: async () => fake as unknown as TransformersModule,
    });
    await a.index(corpus);
    // title + content + one tag per observation
    expect(fake.inferences.length).toBe(corpus.length * 3);
    const r = await a.search("how are invoices grouped for each tenant", 10);
    expect(r.length).toBeGreaterThan(0);
    // FTS hit + vector hit for the keyword query ranks it first
    expect((await a.search("invoices tenant", 10))[0]).toBe(1);
    await a.close?.();
  });

  it("vector half ignores observations older than 90 days", async () => {
    const a = createLegacyAdapter({ loader: fakeV2 });
    await a.index([
      obs(1, "fresh", "fresh text", NOW),
      obs(2, "ancient", "ancient text", NOW - 120 * DAY),
    ]);
    const r = await a.search("zzz unrelated words", 10);
    expect(r).toEqual([1]);
    await a.close?.();
  });

  it("spike variant: no recency window, no freshness, top 20 per half", async () => {
    const a = createLegacyAdapter({ loader: fakeV2, variant: "spike" });
    expect(a.name).toBe("local-legacy-spike");
    await a.index([
      obs(1, "fresh", "fresh text", NOW),
      obs(2, "ancient", "ancient text", NOW - 120 * DAY),
    ]);
    expect((await a.search("zzz unrelated words", 10)).sort()).toEqual([1, 2]);
    await a.close?.();
  });

  it("fails loudly when the v2 model is unavailable", async () => {
    const a = createLegacyAdapter({ loader: async () => null });
    await expect(a.index(corpus)).rejects.toThrow(/not available/);
  });
});
