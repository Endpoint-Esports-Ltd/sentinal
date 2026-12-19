/**
 * Test helper (migration V3): projects whose stored BM25 corpus statistics
 * (`tsv_len_sum`, `tsv_rows`) differ from a recount. Needs a superuser
 * connection, which sees every tenant's rows past RLS. `[]` means exact.
 */
import type { SQL } from "bun";

export async function statsDrift(su: SQL): Promise<unknown[]> {
  return su`SELECT p.tenant_id, p.project_id, p.tsv_len_sum, p.tsv_rows,
      coalesce(s.len, 0) AS len, coalesce(s.n, 0) AS n
    FROM projects p
    LEFT JOIN (SELECT tenant_id, project_id, sum(length(tsv_simple)) AS len, count(*) AS n
                 FROM observations GROUP BY tenant_id, project_id) s
      USING (tenant_id, project_id)
   WHERE p.tsv_len_sum <> coalesce(s.len, 0) OR p.tsv_rows <> coalesce(s.n, 0)`;
}
