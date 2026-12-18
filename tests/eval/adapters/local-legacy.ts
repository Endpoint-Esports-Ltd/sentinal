/**
 * Frozen reference: the local sidecar's search as it was BEFORE Phase 10
 * (v1.49), reproduced here so its numbers (the spike's ".738 today") stay
 * measurable after `src/memory` moves to the retrieval core.
 *
 * - FTS5 `(title, content, tags)` (default unicode61 tokenizer, tags as the
 *   stored JSON text), queried with the AND of quoted terms, `ORDER BY rank`,
 *   positional score `1 − 0.05·i` (`strategies/fts.ts`).
 * - all-MiniLM-L6-v2 (`@xenova/transformers` v2) vectors per field — title,
 *   content (first 2000 chars), each tag — searched globally by L2 distance,
 *   90-day recency window, best field per observation, score `1/(1+d)`
 *   (`vector-store.ts`, `strategies/vector.ts`).
 * - `0.7·vector + 0.3·fts`, then the additive freshness
 *   `(base + 0.1·recency) · quality` (`strategies/hybrid.ts`,
 *   `search/freshness.ts`). Over-fetch factors as in the original.
 *
 * "Now" is the newest corpus timestamp + 1 day, so the 90-day window and the
 * recency boost see the corpus as recent work, like a live DB.
 *
 * `variant: "spike"` is the 2026-12-18 spike's approximation of the same
 * pipeline — the source of the ".738 today" number: best field per
 * observation over ALL vectors (no KNN cut, no 90-day window), top 20 per
 * half, `0.7/0.3`, freshness omitted. The default (`"code"`) follows the
 * shipped code, which on a corpus spanning more than 90 days drops the
 * older observations from the vector half.
 */

import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveTransformers } from "../../../src/memory/native-deps.js";
import type { TransformersModule } from "../../../src/memory/native-deps.js";
import type {
  EvalObservation,
  ObservationId,
  RetrievalAdapter,
} from "../types.js";
import { evalSessionContext } from "./session.js";

const DAY = 86_400_000;
const RECENCY_WINDOW_MS = 90 * DAY;
const MAX_TEXT_LENGTH = 2000;
const MODEL = "Xenova/all-MiniLM-L6-v2";

type Pipe = (
  text: string,
  opts: { pooling: string; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

export interface LegacyOptions {
  /** Injected v2 module (tests); default `resolveTransformers()`. */
  loader?: () => Promise<TransformersModule | null>;
  /** `false` = FTS only (as when sqlite-vec / the model is unavailable). */
  vectors?: boolean;
  /** `"code"` (default): the shipped code; `"spike"`: the spike's approximation. */
  variant?: "code" | "spike";
}

const SPIKE_TOP = 20;

/** The pre-Phase-10 MATCH string: every term required (implicit AND). */
export function legacyFtsQuery(query: string): string {
  return query
    .replace(/['"]/g, "")
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => `"${t}"`)
    .join(" ");
}

function l2(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    s += d * d;
  }
  return Math.sqrt(s);
}

export function createLegacyAdapter(
  opts: LegacyOptions = {},
): RetrievalAdapter {
  const useVectors = opts.vectors ?? true;
  const spike = opts.variant === "spike";
  const db = new Database(":memory:");
  db.run("CREATE VIRTUAL TABLE fts USING fts5(title, content, tags)");
  let observations: readonly EvalObservation[] = [];
  /** Field vectors per observation index. */
  let fields: Float32Array[][] = [];
  let now = Date.now();
  let pipe: Pipe | null = null;

  async function embed(text: string): Promise<Float32Array> {
    const out = await pipe!(text.slice(0, MAX_TEXT_LENGTH), {
      pooling: "mean",
      normalize: true,
    });
    return new Float32Array(out.data);
  }

  /** Observation indexes with the FTS strategy's positional scores. */
  function ftsScores(query: string, limit: number): Map<number, number> {
    let idx: number[];
    let step = 0.05;
    try {
      const rows = db
        .query("SELECT rowid FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?")
        .all(legacyFtsQuery(query), limit) as { rowid: number }[];
      idx = rows.map((r) => r.rowid - 1);
    } catch {
      // Syntax error → the old filter fallback: newest first, 1 − 0.01·i.
      step = 0.01;
      idx = observations
        .map((o, i) => ({ i, t: o.timestamp }))
        .sort((a, b) => b.t - a.t)
        .slice(0, limit)
        .map((x) => x.i);
    }
    return new Map(idx.map((i, pos) => [i, 1 - pos * step]));
  }

  /** Observation indexes with the vector strategy's `1/(1+d)` scores. */
  async function vectorScores(
    query: string,
    limit: number,
  ): Promise<Map<number, number>> {
    if (!pipe) return new Map();
    const q = await embed(query);
    if (spike) {
      return new Map(
        fields
          .map((vs, obs) => {
            const d = Math.min(...vs.map((v) => l2(q, v)));
            return [obs, 1 / (1 + d)] as [number, number];
          })
          .sort((a, b) => b[1] - a[1])
          .slice(0, SPIKE_TOP),
      );
    }
    // VectorStrategy asks the store for 2×limit vectors; the store
    // over-fetches ×3 (a recency window is set), post-filters, slices.
    const storeLimit = limit * 2;
    const knn = fields
      .flatMap((vs, obs) => vs.map((v) => ({ obs, d: l2(q, v) })))
      .sort((a, b) => a.d - b.d)
      .slice(0, storeLimit * 3)
      .filter((r) => observations[r.obs]!.timestamp > now - RECENCY_WINDOW_MS)
      .slice(0, storeLimit);
    const best = new Map<number, number>();
    for (const r of knn) {
      const cur = best.get(r.obs);
      if (cur === undefined || r.d < cur) best.set(r.obs, r.d);
    }
    return new Map(
      [...best.entries()]
        .map(([obs, d]) => [obs, 1 / (1 + d)] as [number, number])
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit),
    );
  }

  async function search(query: string, k: number): Promise<ObservationId[]> {
    // HybridStrategy over-fetches both halves ×2; the spike used top 20.
    const over = spike ? SPIKE_TOP : k * 2;
    const f = ftsScores(query, over);
    const v = await vectorScores(query, over);
    const merged = [...new Set([...v.keys(), ...f.keys()])].map((i) => {
      let score = (v.get(i) ?? 0) * 0.7 + (f.get(i) ?? 0) * 0.3;
      const age = now - observations[i]!.timestamp;
      if (!spike && age < RECENCY_WINDOW_MS) {
        score += (1 - age / RECENCY_WINDOW_MS) * 0.1;
      }
      return { i, score };
    });
    merged.sort((a, b) => b.score - a.score);
    return merged.slice(0, k).map((m) => observations[m.i]!.id);
  }

  return {
    name: !useVectors
      ? "local-legacy-fts"
      : spike
        ? "local-legacy-spike"
        : "local-legacy",
    async index(obs) {
      observations = obs;
      now = Math.max(...obs.map((o) => o.timestamp)) + DAY;
      db.run("DELETE FROM fts");
      const ins = db.prepare(
        "INSERT INTO fts (rowid, title, content, tags) VALUES (?, ?, ?, ?)",
      );
      db.transaction(() => {
        obs.forEach((o, i) =>
          ins.run(i + 1, o.title, o.content, JSON.stringify(o.tags)),
        );
      })();
      fields = [];
      if (!useVectors) return;
      const mod = await (opts.loader ?? (() => resolveTransformers()))();
      if (!mod) throw new Error("@xenova/transformers v2 is not available");
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = true;
      mod.env.useBrowserCache = false;
      mod.env.cacheDir =
        process.env.SENTINAL_EVAL_V2_MODEL_CACHE ??
        join(
          process.env.SENTINAL_HOME ?? join(homedir(), ".sentinal"),
          "models",
        );
      pipe = (await mod.pipeline("feature-extraction", MODEL)) as Pipe;
      for (const o of obs) {
        const vs: Float32Array[] = [];
        for (const text of [o.title, o.content, ...o.tags]) {
          vs.push(await embed(text));
        }
        fields.push(vs);
      }
    },
    search,
    sessionContext(c, budget, { diversify }) {
      return evalSessionContext({
        observations,
        case: c,
        budget,
        diversify,
        search,
      });
    },
    async close() {
      db.close();
    },
  };
}

export const createAdapter = (): RetrievalAdapter => createLegacyAdapter();
