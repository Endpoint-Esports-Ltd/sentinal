/**
 * SQL shape of the hybrid candidate statement (no database): the BM25 corpus
 * statistics come from `projects` (migration V3), never from a per-query
 * scan of the project, and the search `work_mem` value.
 */
import { describe, expect, it } from "bun:test";
import { buildCandidateSql, workMemValue } from "./search-sql.js";

describe("buildCandidateSql", () => {
  it("should read N and avgdl from the project's stored statistics", () => {
    for (const vector of ["none", "exact", "hnsw"] as const) {
      const text = buildCandidateSql({ vector, fts: true });
      expect(text).toContain("tsv_len_sum");
      expect(text).toContain("tsv_rows");
      expect(text).not.toContain("avg(length(");
    }
  });
});

describe("BM25 rescoring", () => {
  it("should compute each term's tf once (the lateral is not inlined)", () => {
    const text = buildCandidateSql({ vector: "none", fts: true });
    // Without the OFFSET 0 barrier the planner pulls the tf subquery up and
    // evaluates it once per reference: twice per pool row and term.
    expect(text).toMatch(/AS tf\s+OFFSET 0\s*\)\s*tf/);
  });
});

describe("workMemValue", () => {
  it("should format megabytes, and leave the server default for 0", () => {
    expect(workMemValue(16)).toBe("16MB");
    expect(workMemValue(0)).toBeNull();
    expect(workMemValue(undefined)).toBeNull();
  });
});
