/**
 * Migration V2 (Phase 4): namespace administration, aliases, the audit log,
 * spec index/history, notifications, team dedupe authors and the D11
 * compliance purge.
 *
 * Every key is tenant-qualified, so a uid, slug or alias id in one tenant
 * can never collide with (and so reveal) another tenant's hidden row. Every
 * table has ENABLE + FORCE RLS with the tenant policy of V1 (deny when
 * `sentinal.tenant` is unset).
 *
 * `audit_log` is append-only for the app role: it is granted INSERT and
 * SELECT only.
 *
 * Purge exception: with `sentinal.role = 'purge'` — set ONLY by
 * `withPurgeScope` (storage/pg/tx.ts, grep-guarded) — the tenant's PRIVATE
 * observations become selectable and deletable, never team rows and never
 * another tenant's. Vector and entity rows go with them through the V1
 * `ON DELETE CASCADE` foreign keys (referential actions bypass RLS), so those
 * tables get no exception and private embeddings stay invisible.
 */

export const V2_TABLES = [
  "namespace_rules",
  "project_aliases",
  "audit_log",
  "specs",
  "spec_events",
  "notifications",
  "notification_reads",
] as const;

const T = "tenant_id = current_setting('sentinal.tenant', true)";
const PURGE = "current_setting('sentinal.role', true) = 'purge'";

const rls = (t: string) =>
  `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${t}_tenant ON ${t} USING (${T}) WITH CHECK (${T});`;

export function v2Sql(appRole: string): string {
  return `
ALTER TABLE observations ADD COLUMN authors text[] NOT NULL DEFAULT '{}';

-- Enqueue time of an embed job (queue-wait / embedding-lag metrics);
-- created_at of the observation is the client's timestamp, not the insert.
ALTER TABLE embed_jobs ADD COLUMN enqueued_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE namespace_rules (
  tenant_id text NOT NULL,
  namespace text NOT NULL,
  project_ids text[] NOT NULL DEFAULT '{}',
  origins text[] NOT NULL DEFAULT '{}',
  auto_promote_threshold integer CHECK (auto_promote_threshold IS NULL OR auto_promote_threshold > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL,
  PRIMARY KEY (tenant_id, namespace),
  FOREIGN KEY (tenant_id, namespace) REFERENCES namespaces(tenant_id, name) ON DELETE CASCADE
);
CREATE TABLE project_aliases (
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  alias_id text NOT NULL,
  canonical_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  PRIMARY KEY (tenant_id, alias_id)
);
CREATE INDEX project_aliases_canonical ON project_aliases (tenant_id, canonical_id);
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  namespace text,
  target jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_tenant_at ON audit_log (tenant_id, at DESC);
CREATE TABLE specs (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  slug text NOT NULL,
  title text NOT NULL,
  status text NOT NULL,
  type text,
  started_at timestamptz,
  completed_at timestamptz,
  tasks jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, project_id, slug),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id) ON DELETE CASCADE
);
CREATE TABLE spec_events (
  id bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  slug text NOT NULL,
  uid uuid NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL,
  UNIQUE (tenant_id, uid),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id) ON DELETE CASCADE
);
CREATE INDEX spec_events_slug ON spec_events (tenant_id, project_id, slug, at);
CREATE TABLE notifications (
  id bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  namespace text NOT NULL,
  project_id text,
  uid uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('info', 'warning', 'error', 'success')),
  title text NOT NULL,
  message text,
  source text,
  spec_slug text,
  author text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, uid),
  FOREIGN KEY (tenant_id, namespace) REFERENCES namespaces(tenant_id, name) ON DELETE CASCADE
);
CREATE INDEX notifications_project ON notifications (tenant_id, project_id, created_at DESC);
CREATE INDEX notifications_namespace ON notifications (tenant_id, namespace, created_at DESC)
  WHERE project_id IS NULL;
CREATE TABLE notification_reads (
  tenant_id text NOT NULL,
  notification_id bigint NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  subject text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, notification_id, subject)
);

${V2_TABLES.map(rls).join("\n")}

CREATE POLICY observations_purge_select ON observations FOR SELECT
  USING (${T} AND ${PURGE} AND visibility = 'private');
CREATE POLICY observations_purge_delete ON observations FOR DELETE
  USING (${T} AND ${PURGE} AND visibility = 'private');

GRANT SELECT, INSERT, UPDATE, DELETE ON
  namespace_rules, project_aliases, specs, spec_events, notifications,
  notification_reads TO "${appRole}";
GRANT SELECT, INSERT ON audit_log TO "${appRole}";
GRANT USAGE ON SEQUENCE audit_log_id_seq, spec_events_id_seq, notifications_id_seq TO "${appRole}";
`;
}
