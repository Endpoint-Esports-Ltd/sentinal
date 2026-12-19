/**
 * Keyword reference adapter: FTS5 (bun:sqlite, in memory) with the spike's
 * identifier-split column, queried with an OR of stop-worded terms
 * (`ftsOrQuery`) and ranked by bm25. This is the "BM25 + identifier split"
 * row of the spike and the keyword half of hybrid-gte.
 */

import { Database } from "bun:sqlite";
import {
  ftsOrQuery,
  identifierTokens,
} from "../../../src/retrieval/identifiers.js";
import type {
  EvalObservation,
  ObservationId,
  RetrievalAdapter,
} from "../types.js";
import { evalSessionContext } from "./session.js";

export interface FtsIndex {
  index(observations: readonly EvalObservation[]): void;
  search(query: string, k: number): ObservationId[];
  close(): void;
}

export function createFtsIndex(): FtsIndex {
  const db = new Database(":memory:");
  db.run(
    "CREATE VIRTUAL TABLE docs USING fts5(title, content, files, idents, tokenize = 'porter unicode61')",
  );
  let ids: ObservationId[] = [];
  return {
    index(observations) {
      db.run("DELETE FROM docs");
      ids = observations.map((o) => o.id);
      const ins = db.prepare(
        "INSERT INTO docs (rowid, title, content, files, idents) VALUES (?, ?, ?, ?, ?)",
      );
      db.transaction(() => {
        observations.forEach((o, i) => {
          const files = o.filePaths.join(" ");
          ins.run(
            i + 1,
            o.title,
            o.content,
            files,
            identifierTokens(`${o.title}\n${o.content}\n${files}`).join(" "),
          );
        });
      })();
    },
    search(query, k) {
      const match = ftsOrQuery(query);
      if (!match) return [];
      const rows = db
        .query(
          "SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY bm25(docs, 2.0, 1.0, 1.0, 1.0) LIMIT ?",
        )
        .all(match, k) as { rowid: number }[];
      return rows.map((r) => ids[r.rowid - 1]!);
    },
    close() {
      db.close();
    },
  };
}

export function createFtsAdapter(): RetrievalAdapter {
  const fts = createFtsIndex();
  let observations: readonly EvalObservation[] = [];
  return {
    name: "fts-identsplit",
    async index(obs) {
      observations = obs;
      fts.index(obs);
    },
    async search(query, k) {
      return fts.search(query, k);
    },
    sessionContext(c, budget, { diversify }) {
      return evalSessionContext({
        observations,
        case: c,
        budget,
        diversify,
        search: async (q, k) => fts.search(q, k),
      });
    },
    async close() {
      fts.close();
    },
  };
}

export const createAdapter = createFtsAdapter;
