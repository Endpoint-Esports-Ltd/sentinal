/**
 * Migration V3 (search-pruning plan, Task 2): BM25 corpus statistics kept on
 * write, so search no longer scans the whole project per query for N and the
 * average document length.
 *
 * - `projects.tsv_len_sum` = Σ length(tsv_simple) and `projects.tsv_rows` =
 *   count(*) over ALL of the project's observations (every visibility and
 *   validity). `tsv_rows` is the triggers' own count: avgdl never mixes a
 *   trigger-kept sum with the hand-maintained `row_count`.
 * - INSERT / DELETE: statement-level triggers over the transition table,
 *   one UPDATE per project in (tenant_id, project_id) order.
 * - UPDATE: a row-level trigger that fires only when a text column changes
 *   the tsvector's length. `markUsed` (read path), quality decay, visibility
 *   and validity updates never fire it, so they never lock `projects`.
 *   (A transition-table trigger cannot take a column list.)
 * - Triggers run with the caller's rights: the app role already updates
 *   `projects`, and every scoped transaction sets `sentinal.tenant`. Rows
 *   never change project; observations reference projects with ON DELETE
 *   CASCADE, so the projects row always exists.
 *
 * The backfill runs as the owner, which is NOSUPERUSER and subject to FORCE
 * RLS (no tenant set → no rows). FORCE is lifted for the backfill and
 * restored in the same transaction (`runMigrations` runs all pending
 * migrations in one).
 */

export function v3Sql(_appRole: string): string {
  return `
ALTER TABLE projects
  ADD COLUMN tsv_len_sum bigint NOT NULL DEFAULT 0,
  ADD COLUMN tsv_rows bigint NOT NULL DEFAULT 0;

ALTER TABLE projects NO FORCE ROW LEVEL SECURITY;
ALTER TABLE observations NO FORCE ROW LEVEL SECURITY;
UPDATE projects p SET tsv_len_sum = s.len, tsv_rows = s.n
  FROM (SELECT tenant_id, project_id, sum(length(tsv_simple)) AS len, count(*) AS n
          FROM observations GROUP BY tenant_id, project_id) s
 WHERE p.tenant_id = s.tenant_id AND p.project_id = s.project_id;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
ALTER TABLE observations FORCE ROW LEVEL SECURITY;

CREATE FUNCTION observations_stats_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tenant_id, project_id, sum(length(tsv_simple)) AS len, count(*) AS n
             FROM stats_new GROUP BY tenant_id, project_id
            ORDER BY tenant_id, project_id LOOP
    UPDATE projects SET tsv_len_sum = tsv_len_sum + r.len, tsv_rows = tsv_rows + r.n
     WHERE tenant_id = r.tenant_id AND project_id = r.project_id;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION observations_stats_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tenant_id, project_id, sum(length(tsv_simple)) AS len, count(*) AS n
             FROM stats_old GROUP BY tenant_id, project_id
            ORDER BY tenant_id, project_id LOOP
    UPDATE projects SET tsv_len_sum = tsv_len_sum - r.len, tsv_rows = tsv_rows - r.n
     WHERE tenant_id = r.tenant_id AND project_id = r.project_id;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION observations_stats_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE projects
     SET tsv_len_sum = tsv_len_sum + length(NEW.tsv_simple) - length(OLD.tsv_simple)
   WHERE tenant_id = NEW.tenant_id AND project_id = NEW.project_id;
  RETURN NULL;
END $$;

CREATE TRIGGER observations_stats_insert AFTER INSERT ON observations
  REFERENCING NEW TABLE AS stats_new
  FOR EACH STATEMENT EXECUTE FUNCTION observations_stats_insert();
CREATE TRIGGER observations_stats_delete AFTER DELETE ON observations
  REFERENCING OLD TABLE AS stats_old
  FOR EACH STATEMENT EXECUTE FUNCTION observations_stats_delete();
CREATE TRIGGER observations_stats_update
  AFTER UPDATE OF title, content, ident_text ON observations
  FOR EACH ROW WHEN (length(OLD.tsv_simple) IS DISTINCT FROM length(NEW.tsv_simple))
  EXECUTE FUNCTION observations_stats_update();
`;
}
