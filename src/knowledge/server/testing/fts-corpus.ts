/**
 * Test helper (search-pruning plan, Tasks 4–5): a deterministic skewed
 * full-text corpus and query set for equivalence tests of the BM25 SQL.
 *
 * - Zipf vocabulary (`w0` most common), so some query terms match most rows
 *   and others only a handful; words repeat inside a row (tf > 1).
 * - English inflections (`deploying`, `deployed`, …) whose simple form differs
 *   from the stem, so a term can match only through `tsv_en` (tf = 1 path).
 * - Two authors, team and private rows, two types, expired and superseded
 *   rows: every `FILTER_O` clause has something to filter.
 *
 * Rows are inserted with raw SQL as their author inside an RLS scope (fast;
 * the V3 triggers still maintain the project's statistics).
 */
import type { SQL } from "bun";
import { newUuidV7 } from "../../protocol/index.js";
import { pgArray } from "../storage/pg/tx.js";

export const CORPUS_AUTHORS = ["alice", "bob"] as const;
export const CORPUS_TYPES = ["decision", "fix"] as const;
const VOCAB = 400;
const INFLECTED = [
  "deploy",
  "deploying",
  "deployed",
  "deploys",
  "running",
  "runs",
  "cached",
  "caching",
];

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

/** Zipf(1) word picker over `w0…w{VOCAB-1}`. */
function zipf(r: () => number): () => string {
  const weights = Array.from({ length: VOCAB }, (_, i) => 1 / (i + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  const cum: number[] = [];
  let acc = 0;
  for (const w of weights) cum.push((acc += w / total));
  return () => {
    const x = r();
    let lo = 0;
    let hi = VOCAB - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    return `w${lo}`;
  };
}

function words(n: number, r: () => number, word: () => string): string {
  return Array.from({ length: n }, () =>
    r() < 0.08 ? INFLECTED[Math.floor(r() * INFLECTED.length)]! : word(),
  ).join(" ");
}

/** Insert `rows` observations into an existing project of `tenant`. */
export async function seedFtsCorpus(
  app: SQL,
  tenant: string,
  projectId: string,
  rows: number,
  seed = 7,
): Promise<void> {
  const r = rng(seed);
  const word = zipf(r);
  const t0 = Date.UTC(2026, 0, 1);
  for (const author of CORPUS_AUTHORS) {
    const titles: string[] = [];
    const contents: string[] = [];
    const types: string[] = [];
    const vis: string[] = [];
    const created: string[] = [];
    const expired: string[] = [];
    const uids: string[] = [];
    for (let i = 0; i < rows / CORPUS_AUTHORS.length; i++) {
      titles.push(words(3 + Math.floor(r() * 4), r, word));
      contents.push(words(8 + Math.floor(r() * 24), r, word));
      types.push(CORPUS_TYPES[r() < 0.7 ? 0 : 1]);
      vis.push(r() < (author === "alice" ? 0.8 : 0.3) ? "team" : "private");
      created.push(
        new Date(t0 + i * 60_000 + (r() < 0.5 ? 0 : 1)).toISOString(),
      );
      expired.push(r() < 0.05 ? new Date(t0).toISOString() : "");
      uids.push(newUuidV7());
    }
    await app.begin(async (tx) => {
      await tx`SELECT set_config('sentinal.tenant', ${tenant}, true), set_config('sentinal.subject', ${author}, true)`;
      await tx.unsafe(
        `INSERT INTO observations
           (tenant_id, project_id, uid, session_id, type, title, content, author, visibility,
            created_at, invalidated_at)
         SELECT $1, $2, u::uuid, 's', ty, ti, co, $3, vi, cr::timestamptz, nullif(ex, '')::timestamptz
           FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
             AS x(u, ty, ti, co, vi, cr, ex)`,
        [
          tenant,
          projectId,
          author,
          pgArray(app, uids, "TEXT"),
          pgArray(app, types, "TEXT"),
          pgArray(app, titles, "TEXT"),
          pgArray(app, contents, "TEXT"),
          pgArray(app, vis, "TEXT"),
          pgArray(app, created, "TEXT"),
          pgArray(app, expired, "TEXT"),
        ],
      );
      // Some of the author's rows are superseded by their predecessor.
      await tx.unsafe(
        `UPDATE observations o SET superseded_by = o.id - 1
          WHERE o.project_id = $1 AND o.author = $2 AND o.id % 29 = 0
            AND EXISTS (SELECT 1 FROM observations p WHERE p.id = o.id - 1)`,
        [projectId, author],
      );
    });
  }
}

export interface FtsQueryCase {
  terms: string[];
  subject: (typeof CORPUS_AUTHORS)[number];
  types?: string[];
  author?: string;
  includeInvalid?: boolean;
}

/** `n` deterministic queries of 1–4 terms, rare and common mixed, with filters. */
export function ftsQueries(n: number, seed = 11): FtsQueryCase[] {
  const r = rng(seed);
  const word = zipf(r);
  return Array.from({ length: n }, () => {
    const k = 1 + Math.floor(r() * 4);
    const terms = Array.from({ length: k }, () =>
      r() < 0.1
        ? INFLECTED[Math.floor(r() * INFLECTED.length)]!
        : r() < 0.3
          ? `w${Math.floor(r() * 5)}`
          : word(),
    );
    const c: FtsQueryCase = {
      terms,
      subject: CORPUS_AUTHORS[r() < 0.5 ? 0 : 1],
    };
    if (r() < 0.2) c.types = ["fix"];
    if (r() < 0.15) c.author = CORPUS_AUTHORS[r() < 0.5 ? 0 : 1];
    if (r() < 0.2) c.includeInvalid = true;
    return c;
  });
}
