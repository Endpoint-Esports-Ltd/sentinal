# Server: Specs, Notifications, Shared Memory + HA

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 3

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Complete the server: spec index/history, notifications, shared memory, namespace administration, real auth wiring, admin maintenance and HA hardening.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phases 2, 3

## Scope (from master plan)

- Wire Phase 3's `authenticate`/`authorize` into every `/v1` route.
  - Tenant and namespace isolation is enforced in the storage queries themselves.
  - Tests prove that cross-tenant and cross-namespace reads fail.
- Namespaces (D9):
  - Admin routes create, list and delete namespaces.
  - **Assignments** of portable project ids: assign, list per namespace, and **move** (`knowledge:admin`, a one-row update). Deleting a namespace with assigned projects is refused.
  - **Auto-assignment rules** per namespace (an explicit project-id list, origin patterns) apply only to *unassigned* projects, in the D9 order:
    - An origin rule matches only if `sha256("v1\n"+displayName) == projectId`.
    - A rule match outranks the sole-namespace fallback.
    - A rule pointing at a namespace the writer cannot write to blocks the fallback, which prevents squatting.
    - A project matched by more than one namespace's rules gets 409 `PROJECT_UNASSIGNED`, listing only namespaces the caller can write to.
    - Add negative tests for squatting and for a forged `displayName`.
  - Assignment changes are audit-logged.
- Specs: idempotent upsert of a spec snapshot (slug, title, status, tasks) per project, append-only events keyed by event uid, and metrics/history reads.
- Notifications: create (project-scoped or namespace-global), list unread per principal and project, mark read.
- Shared memory: a `shared` flag on observations (promote/demote), included in context restore. This is the server-side equivalent of `.sentinal/project-memory.json`; the file channel stays.
- Admin: decay/prune/stats (`knowledge:admin`), and a related-projects search fan-out by a list of `{namespace, projectId}`, filtered by grants.
- HA:
  - Graceful shutdown that drains in-flight requests and releases job claims.
  - A request body size limit.
  - Per-principal rate limiting; per-replica in memory is acceptable and documented.
  - Structured JSON logs with redaction, and Prometheus `/metrics`.
- **Team features (D11):**
  - Promote private → team: an endpoint the author can call, plus an optional per-namespace auto-promotion threshold on the author's own `use_count`, run as a job and off by default.
  - An `author` filter on search and timeline.
  - Admins may delete private observations for compliance (audit-logged) but never read them.
  - Dedupe signatures are computed on normalized text. A teammate's identical `team` observation bumps `occurrences` and records extra authors. A `private` one never merges into another author's row.
- **Auth operations (from the Phase 3 review):**
  - Export Phase 3's `tokensFileState()` as a metric and as a `/readyz` detail.
  - Verify Zitadel PAT introspection against a real or containerized Zitadel. If the tenant or role claims are missing, add a subject→grants mapping fallback at Phase 3's `resolveGrants` seam.
- **Project aliases** handle renamed and transferred repos: an admin operation maps an old id to a canonical id, and reads and writes through the old id resolve to the canonical project.
- **Server CLI**, using Phase 2's registration point: `sentinal knowledge-server tokens create --tenant --namespace … --scope …` (prints the token once and stores only its hash), `namespaces create|list|delete|set-rules`, `projects assign|move|list`, and `aliases add|list`. Phase 7 depends on these commands.
- **Files (owned):** `src/knowledge/server/**`, new `server-*` files in `src/knowledge/protocol/`, `tests/load/**`, and `src/cli/commands/knowledge-server*.ts`. This phase must **not** edit `src/memory/**`, `src/sidecar/**`, `src/cli/index.ts` or `src/knowledge/protocol/index.ts`.
- **Performance and SLOs** ("Retrieval & performance design"):
  - A result cache keyed by `(tenant, project, generation, normalized query, mode, k, model)`.
  - Per-stage histograms on `/metrics`: embed, queue wait, db fts/vector, serialize, cache hits, embedding lag, and the exact-vs-HNSW plan choice.
  - A **recall canary**: a fixed query set compared against an exact scan, alerting when recall@10 drops below 0.95.
  - A **k6 suite** (`tests/load/`) at 1k/10k/100k rows per project, mixing session-start bursts, on-demand searches and writes, with cold and warm caches. It reports p50/p95/p99 against the master SLO table.
  - Tune `ef_search`, `intraOpNumThreads`, pool size and the exact-scan threshold from these measurements.
- New protocol schemas go in new files under `src/knowledge/protocol/`, because Phase 5 consumes the protocol in parallel.

- **Test support (from Phase 3):** `src/knowledge/auth/fake-idp.ts` is a reusable fake OIDC IdP (discovery, JWKS, introspection) for auth integration tests.

- **Carry-over from Phase 2:**
  - Admin purge of private rows.
  - The commit LSN for read-your-writes.
  - An SLO gate on search p99 while the same replica is embedding (Phase 2 records the baseline).
  - Document the `serve` role split (api | embed | all) in the HA docs.
  - Phase 2 replaced LISTEN/NOTIFY with in-process wake plus 500 ms polling, because Bun.SQL has no `listen`.

- **Carry-over from Phase 2 (measured):**
  - Search p99 is 200–244 ms during a 32-doc embed batch on one `--role all` replica, against a 22–25 ms baseline.
  - The SLO gate should run against a split api/embed deployment. Also decide whether `--role all` needs embed throttling: smaller batches, or a yield every N ms.
  - The server eval adapter and parity e2e exist (src/knowledge/server). Keep the server ≥ hybrid-gte on every query set as storage changes.

- **Carry-over from Phase 10 (binding):**
  - The core `FRESHNESS_DEFAULTS` reorder RRF ranks: local nDCG fell from .81 to .53 with them. The server needs a tie-breaker freshness profile like local `LOCAL_FRESHNESS`.
  - Phase 10 added per-query fusion weights (`src/retrieval/fusion.ts`: identifier-shaped queries lean on keywords). Adopt them in the server's hybrid search, then rerun the Phase 2 server eval adapter and parity e2e against Postgres. The server must stay ≥ local-sidecar on every category.
