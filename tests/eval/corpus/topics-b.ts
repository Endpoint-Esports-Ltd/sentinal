/** Synthetic eval topics, part B (fictional — see topics.ts). */

import type { Topic } from "./topics.js";

export const TOPICS_B: Topic[] = [
  {
    key: "scheduling-timezones",
    repo: "tern-jobs",
    area: "timezone-aware scheduling",
    files: [
      "jobs/scheduler/next-run.ts",
      "jobs/scheduler/tz-rules.ts",
      "jobs/scheduler/calendar.ts",
    ],
    idents: ["computeNextRun", "schedule_tz_default", "RecurrenceRule"],
    aspects: [
      {
        title: "Schedules are stored in the owner's timezone",
        doc: "Schedules are stored with the owner's timezone and expanded to UTC only when the next run is computed.",
        para: "recurring jobs fire at the wrong hour after daylight saving",
      },
      {
        title: "Skipped local times run at the next valid minute",
        doc: "When a local time does not exist because clocks jump forward, the run happens at the next valid minute.",
        para: "what happens to a 2:30 job on the night clocks spring ahead",
      },
    ],
    d: "recurrences kept relative to creator locale offsets",
    errors: [
      {
        line: "RecurrenceRule: invalid time 02:30 in Europe/Berlin",
        fix: "computeNextRun moves nonexistent local times forward.",
      },
      {
        line: "job ran twice at 01:30 during fall back transition",
        fix: "Deduplicate runs by UTC instant in calendar.ts.",
      },
    ],
  },
  {
    key: "cache-invalidation",
    repo: "orbit-api",
    area: "catalogue cache invalidation",
    files: [
      "src/cache/catalog-cache.ts",
      "src/cache/invalidation-bus.ts",
      "src/cache/warmup.ts",
    ],
    idents: ["invalidateCatalogKey", "cache_stampede_lock", "CatalogCache"],
    aspects: [
      {
        title: "Cache entries are invalidated through an event bus",
        doc: "Cache entries are invalidated through an event bus so every node drops stale catalogue data within a second.",
        para: "servers keep showing old prices after an edit",
      },
      {
        title: "A lock prevents cache stampedes",
        doc: "A short lock lets only one request rebuild an expired entry while others serve the previous value.",
        para: "many requests rebuild the same expensive value at once",
      },
    ],
    d: "published notifications purge outdated stored listings across machines",
    errors: [
      {
        line: "CatalogCache: invalidation message dropped, consumer lag 9000",
        fix: "invalidateCatalogKey falls back to a short TTL when lag is high.",
      },
      {
        line: "deadlock waiting for cache_stampede_lock",
        fix: "Give the stampede lock an expiry and release it in finally.",
      },
    ],
  },
  {
    key: "db-migrations",
    repo: "orbit-api",
    area: "database migrations",
    files: [
      "db/migrate/runner.ts",
      "db/migrate/online-backfill.ts",
      "db/migrate/lock.ts",
    ],
    idents: ["runPendingMigrations", "migration_lock_id", "MigrationRunner"],
    aspects: [
      {
        title: "Column additions and backfills are separate migrations",
        doc: "Adding a column and backfilling it are separate migrations so deploys never hold long table locks.",
        para: "avoid locking big tables when introducing a new field",
      },
      {
        title: "Only one instance runs migrations",
        doc: "An advisory lock ensures only one instance runs migrations when several pods start together.",
        para: "two servers tried to apply schema changes simultaneously",
      },
    ],
    d: "schema extension split from population steps keeping writes unblocked",
    errors: [
      {
        line: "MigrationRunner: lock timeout on table orders after 30s",
        fix: "Split the orders backfill into batches of 5000 rows.",
      },
      {
        line: "duplicate key value violates unique constraint schema_versions_pkey",
        fix: "runPendingMigrations takes migration_lock_id before reading versions.",
      },
    ],
  },
  {
    key: "webhook-signing",
    repo: "orbit-api",
    area: "webhook signatures",
    files: [
      "src/webhooks/signer.ts",
      "src/webhooks/delivery.ts",
      "src/webhooks/replay-guard.ts",
    ],
    idents: ["signWebhookPayload", "webhook_tolerance_sec", "WebhookDelivery"],
    aspects: [
      {
        title: "Webhooks carry an HMAC signature with a timestamp",
        doc: "Webhooks carry an HMAC signature over the timestamp and body so receivers can verify origin and freshness.",
        para: "how do partners check that a callback really came from us",
      },
      {
        title: "Failed deliveries retry with exponential backoff",
        doc: "Failed deliveries retry with exponential backoff for up to three days, then the endpoint is disabled.",
        para: "what happens when a partner endpoint keeps failing",
      },
    ],
    d: "outgoing notifications authenticated via keyed digest plus dated header",
    errors: [
      {
        line: "WebhookDelivery: signature mismatch reported by receiver",
        fix: "signWebhookPayload signs the raw bytes instead of re-serialized JSON.",
      },
      {
        line: "replay rejected: timestamp outside tolerance window",
        fix: "Widened webhook_tolerance_sec and documented NTP requirements.",
      },
    ],
  },
  {
    key: "audit-log",
    repo: "tern-jobs",
    area: "audit logging",
    files: [
      "packages/audit/audit-writer.ts",
      "packages/audit/hash-chain.ts",
      "packages/audit/retention.ts",
    ],
    idents: ["appendAuditEvent", "audit_retention_days", "AuditWriter"],
    aspects: [
      {
        title: "Audit events form a hash chain",
        doc: "Each audit event stores the hash of the previous one, so tampering with history is detectable.",
        para: "prove nobody edited the security history",
      },
      {
        title: "Audit records are kept for seven years",
        doc: "Audit records are kept for seven years in cold storage and only aggregated counts stay online.",
        para: "how long do we retain compliance logs",
      },
    ],
    d: "tamper evidence through linked digests across successive entries",
    errors: [
      {
        line: "AuditWriter: chain broken at sequence 88123",
        fix: "appendAuditEvent serializes writes per tenant to keep the chain ordered.",
      },
      {
        line: "retention job deleted rows newer than audit_retention_days",
        fix: "Fixed the date comparison in retention.ts to use UTC.",
      },
    ],
  },
  {
    key: "i18n-plurals",
    repo: "mosaic-web",
    area: "translation plurals",
    files: [
      "src/i18n/messages.ts",
      "src/i18n/plural-rules.ts",
      "src/i18n/extract.ts",
    ],
    idents: ["formatPluralMessage", "i18n_fallback_locale", "MessageCatalog"],
    aspects: [
      {
        title: "Plural forms follow CLDR rules per language",
        doc: "Plural forms follow CLDR rules for each language, so Polish and Arabic get all their categories.",
        para: "item counts read wrong in some languages",
      },
      {
        title: "Missing translations fall back to English",
        doc: "Missing translations fall back to English at runtime and are reported by the nightly extraction job.",
        para: "what users see when a string was never translated",
      },
    ],
    d: "quantity wording varies by locale grammar classes",
    errors: [
      {
        line: "MessageCatalog: missing plural category 'few' for locale pl",
        fix: "Added the few category to the Polish catalogue and a lint for it.",
      },
      {
        line: "formatPluralMessage received NaN count",
        fix: "Coerce counts to numbers before plural selection.",
      },
    ],
  },
  {
    key: "upload-chunking",
    repo: "mosaic-web",
    area: "resumable uploads",
    files: [
      "src/uploads/chunk-uploader.ts",
      "src/uploads/resume-state.ts",
      "src/uploads/checksum.ts",
    ],
    idents: ["uploadNextChunk", "upload_chunk_bytes", "ChunkUploader"],
    aspects: [
      {
        title: "Large uploads are split into eight megabyte chunks",
        doc: "Large uploads are split into eight megabyte chunks that can be resumed after a dropped connection.",
        para: "continue a big file transfer after the network drops",
      },
      {
        title: "Each chunk is verified with a checksum",
        doc: "Each chunk is verified with a checksum on the server before the upload offset advances.",
        para: "detect corrupted pieces of a transferred file",
      },
    ],
    d: "sizeable transfers divided into restartable pieces",
    errors: [
      {
        line: "ChunkUploader: offset mismatch, server has 16777216 bytes",
        fix: "uploadNextChunk asks the server for the offset after reconnecting.",
      },
      {
        line: "checksum mismatch for chunk 7",
        fix: "Compute the checksum on the exact bytes sent, not the re-read slice.",
      },
    ],
  },
  {
    key: "session-cookies",
    repo: "orbit-api",
    area: "session cookies",
    files: [
      "packages/auth/cookie-session.ts",
      "packages/auth/csrf.ts",
      "packages/auth/session-rotation.ts",
    ],
    idents: ["issueSessionCookie", "session_idle_minutes", "CookieSession"],
    aspects: [
      {
        title: "Session cookies are HttpOnly and SameSite Lax",
        doc: "Session cookies are HttpOnly, Secure and SameSite Lax so scripts cannot read them and cross-site posts drop them.",
        para: "protect the login cookie from javascript and other sites",
      },
      {
        title: "Session ids rotate after login",
        doc: "The session id rotates after login and after privilege changes to prevent fixation attacks.",
        para: "stop attackers from planting a known session identifier",
      },
    ],
    d: "browser credentials hidden from client scripting with strict origin policy",
    errors: [
      {
        line: "CookieSession: cookie dropped by browser, SameSite=None without Secure",
        fix: "issueSessionCookie always sets Secure outside localhost.",
      },
      {
        line: "CSRF token mismatch after session rotation",
        fix: "Re-issue the CSRF token together with the rotated session.",
      },
    ],
  },
  {
    key: "rbac",
    repo: "orbit-api",
    area: "role-based permissions",
    files: [
      "src/access/policy-engine.ts",
      "src/access/role-graph.ts",
      "src/access/permission-cache.ts",
    ],
    idents: ["checkPermission", "role_inherit_depth", "PolicyEngine"],
    aspects: [
      {
        title: "Roles inherit permissions through a graph",
        doc: "Roles inherit permissions through a directed graph, and cycles are rejected when a role is saved.",
        para: "can an admin role include everything an editor can do",
      },
      {
        title: "Deny rules win over allow rules",
        doc: "An explicit deny rule always wins over any allow rule, whatever the order they were granted in.",
        para: "conflicting access grants which one takes precedence",
      },
    ],
    d: "capabilities passed down along parent hierarchy edges",
    errors: [
      {
        line: "PolicyEngine: cycle detected in role graph (editor -> reviewer -> editor)",
        fix: "Reject cyclic role assignments when saving in role-graph.",
      },
      {
        line: "checkPermission exceeded role_inherit_depth of 8",
        fix: "Flattened inherited permissions into the permission cache.",
      },
    ],
  },
  {
    key: "metrics-rollup",
    repo: "tern-jobs",
    area: "metrics rollups",
    files: [
      "jobs/metrics/rollup.ts",
      "jobs/metrics/downsample.ts",
      "jobs/metrics/late-points.ts",
    ],
    idents: ["rollupMetricWindow", "metrics_raw_retention", "RollupJob"],
    aspects: [
      {
        title: "Raw metrics are downsampled after a week",
        doc: "Raw metric points are downsampled to five minute buckets after a week and to hourly after ninety days.",
        para: "how long do we keep full resolution monitoring data",
      },
      {
        title: "Late points reopen their rollup window",
        doc: "Points that arrive late reopen their rollup window instead of being dropped, up to six hours back.",
        para: "dashboard numbers change hours after the fact",
      },
    ],
    d: "telemetry precision reduced progressively as samples age",
    errors: [
      {
        line: "RollupJob: overlapping windows for series cpu.user",
        fix: "rollupMetricWindow aligns windows to bucket boundaries.",
      },
      {
        line: "late point older than 6h discarded",
        fix: "Count discarded late points and expose them as a metric.",
      },
    ],
  },
];
