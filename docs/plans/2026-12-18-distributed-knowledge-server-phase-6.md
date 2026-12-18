# Client Sync + Knowledge CLI

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 4

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Sync the remaining centralized data from clients, and ship the CLI for users and operators.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phases 4, 5

## Scope (from master plan)

- **Client sync**
  - Push spec snapshots and events through the outbox, triggered by `SpecStore.syncFromPlanFile` and spec events.
  - Fetch notifications for the session-start digest.
  - `memory_share` and `memory_save({shared})` set the server's shared flag. The file channel stays.
  - Restore merges server-side shared memory.
- **`spec_metrics`** reads server history when the local DB lacks it, e.g. in a fresh ephemeral home.
- **`sentinal knowledge` CLI**
  - `login [--route <name>]`: OAuth 2.0 device flow against the route's issuer. Tokens are stored per route with mode 0600 under `SENTINAL_HOME` and refreshed.
  - `logout`.
  - `servers`: list the configured servers and show which server and namespace the current project resolves to, and how (cache, locate, match or default).
  - `assign [--server] [--namespace]`: associates the current project. Without flags it discovers first and then **asks the user**, listing the servers and the namespaces the caller can write to.
  - `status`: server, auth, namespace, project id and outbox depth per route.
  - `flush [--timeout]`: for job teardown. Wraps Phase 5's `flushAll`, prints the count of unsent items and **exits non-zero** when any remain.
  - `push [--map <pathKey>=<projectId|origin>] [--server] [--namespace] [--non-interactive] [--dry-run]`: implements D8. Imports local, never-remote observations and maps path keys to portable ids. It is idempotent.
    - For each project, it **discovers** the server and namespace (D10) and associates automatically when exactly one matches.
    - When there is no match or more than one, it **asks the user** to pick the server and namespace, and the server then assigns the project.
    - With `--non-interactive`, it reports those projects as unresolved and skips them.
    - It reports keys it cannot map, such as checkouts that no longer exist, instead of guessing.
    - It prints a per-project summary: server, namespace, sent and skipped.
- **Team features (D11):**
  - `memory_save` gains `visibility?: "team" | "private"`.
  - `memory_search`/`memory_timeline` gain `author?` and show the author.
  - `memory_share` promotes a private memory to team, and to curated/shared.
  - `sentinal knowledge promote <id>`.
  - `push` applies the visibility defaults and path normalization.
  - These change zod schemas exposed through `server.tool`, so update the shipped rules and recipes that document their payloads (see the `sentinal-schema-prose-drift` skill).
- **`sentinal project id`** (added in Phase 1) also prints the resolved server and namespace.
- The `sentinal knowledge-server` subcommands are **not** in this phase; Phases 2 and 4 build them.
- **Files (owned):** `src/knowledge/client/**` (sync), `src/spec/**` outbox hooks, `src/hooks/session-notifications.ts`, `src/memory/shared.ts`, `src/cli/commands/knowledge.ts` + `src/cli/commands/knowledge/**` (client CLI; never `knowledge-server*.ts`), `src/cli/commands/project-id*.ts`, `src/cli/index.ts`, `src/cli/commands/doctor*.ts`, `src/memory/write-mcp-tools.ts`, `src/memory/mcp-tools.ts`, the shared-memory tool, and shipped prose that documents those payloads (`targets/*/rules/`, `targets/*/commands/`, `targets/opencode/skills/`; mind the parity baselines).
- **`sentinal doctor`** gains knowledge checks: route resolution, reachability, auth, protocol/model compatibility, and a warning for a non-portable project id.
- **MCP:** prefer extending existing tools. If any tool is added, update the MCP tool counts in `.sentinal/rules/sentinal-mcp-servers.md` and `README.md`.

- **Carry-over from Phase 1:** `src/memory/shared.ts` is 410 lines, over the 400 warning. Split it when this phase touches it.

- **Carry-over from Phase 10:** `sentinal doctor` should warn when the transformers v3 embedder is unavailable (vector search falls back to FTS only) and should show re-embed progress, using `memory reembed --status`.

- **Carry-over from Phase 5 plan approval:**
  - Remote usage recording for search hits: call the server's usage endpoint once it exists. Phase 5 records usage locally, via `recordUse` on `/memory/search` and the ids `/context` renders.
  - Remote `memory_maintain` decay/prune through a server admin endpoint (needs `knowledge:admin`). Phase 5's local maintenance skips rows routed to the server.

- **Carry-overs from Phase 5 (merged `3befb99`; see its Implementation Notes):**
  - **Security, binding:** queued patch/delete outbox rows drain to the route's *current* url, but their scope was checked only when they were queued. When a project's route or server changes, re-check each queued row at drain time (same server identity, tenant and project, else move it to a dead-letter queue and report it). Test it.
  - Flush the outbox in the CLI SIGTERM handler (`src/cli/commands/sidecar.ts`), time-bounded like `shutdown.ts`.
  - Per-route stats in `memory_maintain stats` and remote maintenance (decay/prune through the server admin endpoints, `knowledge:admin`).
  - `knowledge push` backfills rows that existed before a project was routed. The sweep only covers rows after the routing watermark.
  - `knowledge login` writes `$SENTINAL_HOME/knowledge-tokens/<name>.json` `{accessToken, expiresAt?}` (mode 0600), which Phase 5's `bearerFor` reads.

- **Carry-overs from Phase 4 (merged `deb942a`; see its Implementation Notes and `src/knowledge/server/HA.md`):**
  - Sync specs, notifications and shared memory against Phase 4's endpoints, using the schemas in `src/knowledge/protocol/server-{specs,notifications,team,admin}.ts` (now exported from the protocol barrel).
  - Handle the Phase 4 error codes in `server-errors.ts`. On 503 `WRITE_TIMEOUT`, retry with the **same uid**; a write that did commit replays as 200. On `NOT_CAUGHT_UP`, retry. On `MODEL_NOT_READY`, back off.
  - Read-your-writes: send `MIN_LSN_HEADER` with the last `LSN_HEADER` value the client saw (`server-team.ts`).
  - Remote `memory_maintain` and stats go through the server's admin maintain endpoint (`MaintainRequestSchema`, `knowledge:admin`), replacing Phase 5's local skip.
  - The `knowledge` client CLI never imports or edits `knowledge-server*.ts`; those are the server admin CLI (Phase 4).
