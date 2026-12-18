# Client Remote Backend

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

**Goal:** Make the local sidecar remote-primary for any project that resolves to a knowledge server and namespace (decisions D2, D4, D9 and D10 of the master plan). Every memory consumer keeps calling the sidecar unchanged.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phases 1, 2, 3, 10

## Scope (from master plan)

- Server resolution + discovery (D10), in `src/knowledge/client/resolve.ts`:
  - Load and validate the server list in `$SENTINAL_HOME/knowledge.json` (or `SENTINAL_KNOWLEDGE_CONFIG`), plus the implicit `SENTINAL_KNOWLEDGE_URL` server.
  - `resolveProject(projectKey, {interactive})` returns `{server, namespace} | {unresolved, candidates} | null`. Resolution order:
    1. cached association;
    2. `POST /v1/locate` on candidate servers, where exactly one hit is associated;
    3. the single matching or only server, relying on server-side auto-assignment;
    4. otherwise unresolved.
  - Store associations in `$SENTINAL_HOME` with a TTL. Memoize per job.
  - An unresolved project stays **local-only** in hooks and agents, and raises one notification. Asking the user happens only in Phase 6's interactive CLI.
  - A 409 `PROJECT_UNASSIGNED` on write also leaves the project local-only, with the writes kept in the outbox, and raises one notification.
  - Project-local `.sentinal/knowledge.json` may only name a server. The selection is honoured only if that server's `match` covers the repo (by project id or origin). Any `url`, `token*` or `login` key in it is a hard error. Together these stop a cloned repo from redirecting memory or borrowing another server's credential.
- **Process-wide id override:** `SENTINAL_PROJECT_ID` (Phase 1) applies to the whole process. The sidecar serves many projects, so apply the env override only to the project whose workspace matches the process's launch project, never to every project it resolves. Per-project overrides come from `.sentinal/project-id`, subject to the trust rule.
- `src/knowledge/client/http.ts` is a typed `/v1` client. It reads the bearer from the route (token, tokenEnv, tokenFile or the login store), applies timeouts and retry with jitter, and runs a `/v1/meta` compatibility check. Keep one instance per route.
- `RemoteKnowledgeBackend` is used by the sidecar memory routes (`/observation`, `/context`, `/memory/*`):
  - It maps project path keys to `(route, namespace, portable id)`.
  - It exposes remote ids to callers and writes results into the local read cache.
  - A project with no route uses today's local path unchanged.
- **Before every send (D11):**
  - Apply `normalizePaths` (repo root = this project's workspace and main checkout, home = `$HOME`) to title, content and file_paths. The local DB keeps the originals.
  - Set `visibility` from the `knowledge.json` defaults: auto-captured `error`/`fix` are private, everything else team, configurable per user and per server.
  - Remote results show `author`.
- Local SQLite migration V17 adds:
  - an `outbox` table (uid, route, kind, payload, attempts, next_attempt_at, last_error);
  - `observations.visibility` (nullable; null means the default applies at send time);
  - `observations.remote_id` and `observations.uid`.
- Writes are **write-through**: they go to the server immediately and enter the outbox only on failure.
- The outbox drainer runs on reconnect, on an interval, on session end (a bounded synchronous flush) and on sidecar shutdown.
- The outbox location is overridable with `SENTINAL_KNOWLEDGE_OUTBOX_DIR`, so it can live on a persistent volume that survives the job.
- Export a `flushAll({timeout})` returning `{sent, remaining}` that runs the direct-store sweep first. Phase 6's CLI wraps it and exits non-zero when `remaining > 0`.
- Direct-store fallbacks (sidecar down) write local rows with a uid. An outbox sweep enqueues unsynced rows of routed projects.
- **Speed:**
  - Prefetch `/v1/projects/{id}/session-context` at sidecar boot.
  - Session context uses stale-while-revalidate from the local cache, revalidated with the ETag (`If-None-Match`).
  - On-demand search goes to the network first with a 300 ms timeout, then falls back to the cache.
  - Use one keep-alive connection per server and accept gzip.
  - Pending outbox writes are merged into results (read-your-writes).
  - Full text is fetched lazily with `memory_get`.
- Thin client: when a route is configured, the sidecar never loads the embedding model for routed projects. Offline search falls back to cached FTS/keyword search.
- `memory_maintain` and the related-search fan-out (`related.json` entries may resolve to different servers and namespaces) go to the server in remote mode.
- Local mode (no servers configured) must keep today's behaviour. V17 only adds an empty table and nullable columns. The existing suite passes unchanged, and a test proves that no network calls happen and the model still loads locally.
- **Files (owned):** `src/knowledge/client/**`, new `client-*` files in `src/knowledge/protocol/`, `src/sidecar/memory-routes.ts` and new sidecar modules, `src/memory/migrations*.ts` (V17), `src/memory/maintain-mcp-tools.ts`, `src/memory/related-search.ts`. This phase does **not** edit `src/cli/**`.
- The test double is Phase 2's protocol plus a fake server. No Postgres is needed in this phase's tests.

- **Carry-over from Phase 10:**
  - Usage counts are recorded on `memory_get` only. The hook callers of `/memory/search` (session restore, prompt context) do not record usage yet. Wire them up when this phase makes memory routes remote-primary.
  - Local search now uses the v2 vectors and the V16 schema; `memory reembed --status` shows coverage. The remote cache and outbox (V17) build on that schema.
