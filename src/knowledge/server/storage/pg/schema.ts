/**
 * Knowledge-server schema migrations (Postgres + pgvector).
 *
 * Tenant isolation (master plan, "Tenant isolation"):
 * - ENABLE + FORCE ROW LEVEL SECURITY on every tenant table (`RLS_TABLES`).
 * - Policies compare with `current_setting('sentinal.tenant', true)`, which
 *   is NULL when unset, so an unset tenant matches nothing (deny).
 * - The server connects as a NON-owner app role (granted DML only);
 *   migrations run as the owner role. A superuser bypasses RLS even with
 *   FORCE, which is why `serve` refuses one (`checkAppRole`).
 *
 * D11 visibility: `observations` SELECT also requires
 * `visibility = 'team' OR author = sentinal.subject`. The ONE exception is
 * `sentinal.role = 'embed'`, set only by `withEmbedScope` (storage/pg/tx.ts)
 * for the embed queue: it relaxes the private-visibility predicate for
 * SELECT only, never the tenant predicate, and never for UPDATE/DELETE of
 * observations.
 *
 * `embed_jobs` deliberately has NO RLS: it holds ids only (no content), so
 * the queue can claim work across tenants and then read the content inside
 * a tenant-scoped transaction. `schema_migrations` holds no tenant data.
 *
 * `observation_vectors` / `observation_entities` carry denormalized
 * `author`/`visibility` so their policies are plain column predicates that
 * do not defeat the HNSW index.
 */

import { V2_TABLES, v2Sql } from "./schema-v2.js";
import { v3Sql } from "./schema-v3.js";

export interface Migration {
  version: number;
  name: string;
  sql(appRole: string): string;
}

/** V1 tenant tables (policies below). */
const V1_TABLES = [
  "tenants",
  "namespaces",
  "projects",
  "project_assignments",
  "observations",
  "observation_vectors",
  "observation_entities",
] as const;

export const RLS_TABLES = [...V1_TABLES, ...V2_TABLES] as const;

const T = "tenant_id = current_setting('sentinal.tenant', true)";
const SUBJ = "current_setting('sentinal.subject', true)";
const EMBED = "current_setting('sentinal.role', true) = 'embed'";
const VISIBLE = `(visibility = 'team' OR author = ${SUBJ})`;

function tenantPolicy(table: string, expr = T): string {
  return `CREATE POLICY ${table}_tenant ON ${table} USING (${expr}) WITH CHECK (${expr});`;
}

function enableRls(table: string): string {
  return `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`;
}

const V1 = (appRole: string) => `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE tenants (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE namespaces (
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);
CREATE TABLE projects (
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id text NOT NULL,
  display_name text,
  generation bigint NOT NULL DEFAULT 0,
  row_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, project_id)
);
CREATE TABLE project_assignments (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  namespace text NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  assigned_by text NOT NULL,
  PRIMARY KEY (tenant_id, project_id),
  FOREIGN KEY (tenant_id, namespace) REFERENCES namespaces(tenant_id, name)
);
CREATE TABLE observations (
  id bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  uid uuid NOT NULL,
  session_id text NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  file_paths text[] NOT NULL DEFAULT '{}',
  tags text[] NOT NULL DEFAULT '{}',
  metadata jsonb NOT NULL DEFAULT '{}',
  quality_score real NOT NULL DEFAULT 1,
  author text NOT NULL,
  visibility text NOT NULL CHECK (visibility IN ('team', 'private')),
  shared boolean NOT NULL DEFAULT false,
  dedupe_signature text,
  occurrences integer NOT NULL DEFAULT 1,
  last_seen timestamptz,
  created_at timestamptz NOT NULL,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  valid_from timestamptz,
  invalidated_at timestamptz,
  superseded_by bigint REFERENCES observations(id) ON DELETE SET NULL,
  citations jsonb NOT NULL DEFAULT '[]',
  last_used_at timestamptz,
  use_count integer NOT NULL DEFAULT 0,
  ident_text text NOT NULL DEFAULT '',
  tsv_en tsvector GENERATED ALWAYS AS
    (to_tsvector('english'::regconfig, title || ' ' || content || ' ' || ident_text)) STORED,
  tsv_simple tsvector GENERATED ALWAYS AS
    (to_tsvector('simple'::regconfig, title || ' ' || content || ' ' || ident_text)) STORED,
  UNIQUE (tenant_id, uid),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id) ON DELETE CASCADE
);
CREATE TABLE observation_vectors (
  observation_id bigint NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  chunk smallint NOT NULL,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  author text NOT NULL,
  visibility text NOT NULL,
  dim smallint NOT NULL,
  dtype text NOT NULL,
  embedding halfvec(384) NOT NULL,
  PRIMARY KEY (observation_id, model_id, chunk)
);
CREATE TABLE observation_entities (
  observation_id bigint NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  author text NOT NULL,
  visibility text NOT NULL,
  kind text NOT NULL,
  key text NOT NULL,
  PRIMARY KEY (observation_id, kind, key)
);
CREATE TABLE embed_jobs (
  observation_id bigint PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  model_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  run_after timestamptz NOT NULL DEFAULT now(),
  last_error text
) WITH (fillfactor = 70);

CREATE INDEX observations_recent ON observations (tenant_id, project_id, created_at DESC)
  INCLUDE (id, type, title, author, visibility);
CREATE INDEX observations_author ON observations (tenant_id, project_id, author);
CREATE INDEX observations_dedupe ON observations (tenant_id, project_id, dedupe_signature, created_at)
  WHERE dedupe_signature IS NOT NULL;
CREATE INDEX observations_tsv_en ON observations USING gin (tsv_en);
CREATE INDEX observations_tsv_simple ON observations USING gin (tsv_simple);
CREATE INDEX observation_vectors_scope ON observation_vectors (tenant_id, project_id, model_id);
CREATE INDEX observation_vectors_hnsw ON observation_vectors
  USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX observation_entities_key ON observation_entities (tenant_id, project_id, key);
CREATE INDEX embed_jobs_run_after ON embed_jobs (run_after);

ALTER TABLE observations SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE observation_vectors SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE embed_jobs SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);

${V1_TABLES.map(enableRls).join("\n")}
${tenantPolicy("tenants", "id = current_setting('sentinal.tenant', true)")}
${tenantPolicy("namespaces")}
${tenantPolicy("projects")}
${tenantPolicy("project_assignments")}

CREATE POLICY observations_select ON observations FOR SELECT
  USING (${T} AND (${VISIBLE} OR ${EMBED}));
CREATE POLICY observations_insert ON observations FOR INSERT
  WITH CHECK (${T} AND author = ${SUBJ});
CREATE POLICY observations_update ON observations FOR UPDATE
  USING (${T} AND ${VISIBLE}) WITH CHECK (${T} AND ${VISIBLE});
CREATE POLICY observations_delete ON observations FOR DELETE
  USING (${T} AND ${VISIBLE});

${["observation_vectors", "observation_entities"]
  .map(
    (t) => `
CREATE POLICY ${t}_read ON ${t} FOR SELECT USING (${T} AND (${VISIBLE} OR ${EMBED}));
CREATE POLICY ${t}_insert ON ${t} FOR INSERT WITH CHECK (${T});
CREATE POLICY ${t}_update ON ${t} FOR UPDATE USING (${T} AND (${VISIBLE} OR ${EMBED})) WITH CHECK (${T});
CREATE POLICY ${t}_delete ON ${t} FOR DELETE USING (${T} AND (${VISIBLE} OR ${EMBED}));`,
  )
  .join("\n")}

DO $$ BEGIN
  EXECUTE 'GRANT USAGE ON SCHEMA ' || quote_ident(current_schema()) || ' TO "${appRole}"';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tenants, namespaces, projects, project_assignments, observations,
  observation_vectors, observation_entities, embed_jobs TO "${appRole}";
GRANT SELECT ON schema_migrations TO "${appRole}";
GRANT USAGE ON SEQUENCE observations_id_seq TO "${appRole}";

SELECT set_config('sentinal.tenant', 'default', true);
INSERT INTO tenants (id) VALUES ('default') ON CONFLICT DO NOTHING;
INSERT INTO namespaces (tenant_id, name) VALUES ('default', 'default') ON CONFLICT DO NOTHING;
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "observations-core", sql: V1 },
  { version: 2, name: "phase4-admin-specs-notifications", sql: v2Sql },
  { version: 3, name: "bm25-corpus-stats", sql: v3Sql },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
