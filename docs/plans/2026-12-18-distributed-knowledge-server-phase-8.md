# E2E Ephemeral-Agent Proof + Docs

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 5

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Prove the end-to-end goal, and document it for users and for Sentinal developers.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phases 6, 7

## Scope (from master plan)

- **Isolated E2E** (`tests/e2e/`, opt-in; see the `sentinal-e2e-harness` and `sentinal-bun-e2e-discovery` skills). Start the server against a test Postgres, then:
  - Job A runs with a fresh `SENTINAL_HOME` and a clone at path X, and records memory.
  - Job B runs with another fresh home and a clone of the same origin at path Y. It recalls job A's memory at session start and through `memory_search`.
- **Routing/namespace scenario:**
  - Two origins under different orgs route to two namespaces, and in a second variant to two servers.
  - A token granted only `endpoint` cannot read `hcd`.
  - A project is moved to another namespace by admin, and clients keep working without config changes.
  - **Discovery:** a fresh home with two servers configured finds the project's server and namespace through `locate` without any `match` config. An ambiguous project stays local-only and raises one notification. `knowledge push --non-interactive` reports it as unresolved.
  - An unassigned project that matches two namespaces' rules gets 409 `PROJECT_UNASSIGNED`.
  - A project-local `.sentinal/knowledge.json` cannot inject a URL.
- **Team scenario (D11):**
  - Two users share one namespace. User A's auto-captured error is private: A recalls it and B does not.
  - A's `memory_save` decision is visible to B, with A as author.
  - Promoting A's private memory makes it visible to B.
  - Absolute paths from A's clone arrive repo-relative, and B's identical observation dedupes into A's.
- **Outage scenario:**
  - The server is down during job A, so its writes go to the outbox.
  - After recovery, `sentinal knowledge flush` drains the outbox with no duplicates.
- **Killed-job scenario:** job A is SIGKILLed mid-session, so no session-end hook runs. With `SENTINAL_KNOWLEDGE_OUTBOX_DIR` on a surviving volume, the next `flush` delivers everything. Without it, write-through already sent the writes made before the kill.
- **Files (owned):** `tests/e2e/knowledge*`, `docs/knowledge-server.md` (client guide; the operator guide belongs to Phase 7), `README.md`, `.sentinal/rules/**`.
- **Dual target:** confirm that the Claude Code hooks and the OpenCode 1/2 engines need no adapter change, with a smoke test through each path.
- **Docs:**
  - A README section.
  - `docs/knowledge-server.md`: user configuration for Multica-style agent frameworks (env vars, `knowledge.json` servers, discovery, flush on teardown). Include client samples for both setups, one namespace per org and one server per org, matching Phase 7's operator samples.
  - `.sentinal/rules/sentinal-knowledge-server.md`: a developer rule covering the architecture, contracts and gotchas.
  - Updates to `sentinal-mcp-servers.md`, `sentinal-sidecar.md` and `sentinal-project.md` wherever behaviour changed.

- **Carry-overs from Phase 4 (merged `deb942a`):** the outage scenario also covers a write that times out server-side (503 `WRITE_TIMEOUT`) and is retried with the same uid without duplicating. `sentinal-knowledge-server.md` records the `Bun.SQL` rule from HA.md: no plain pooled queries on hot paths (`sql.begin` / `withScope` only).

- **Carry-overs from Phase 7 (merged `fa6a6b4`):** the E2E server can come from the compose stack (`deploy/compose/`, with `phase8-` resource names cleaned up on exit) or from a direct `serve`. `docs/knowledge-server.md` (client guide) links to `docs/knowledge-server-operations.md` (operator guide) instead of duplicating it, and its client samples match the operator samples for both setups. Phase 7's guide words the human sign-in step without `knowledge login`; once Phase 6 merges, update that step to use `sentinal knowledge login`. That is in `docs/knowledge-server-operations.md`, a Phase 7 file, which Phase 8 may edit for this cross-reference only.

- **Carry-overs from Phase 6 (merged `1102a34`):**
  - `sentinal knowledge login|servers|assign|status|flush|push|promote|dead-letters` now exist. The E2E scenarios drive them, not internals. The outage scenario ends with `knowledge flush`. The ambiguous-project scenario checks `knowledge push --non-interactive` reporting "unresolved".
  - Security scenario: queue writes, then change the project's route, server or login identity (different subject or tenant), and assert that `flush` dead-letters them (`knowledge dead-letters` shows ids and counts only). An OIDC refresh of the same identity must still drain.
  - Update the human sign-in step in `docs/knowledge-server-operations.md` to `sentinal knowledge login`, as a cross-reference only.
  - Document the OIDC limitation: discovery endpoints must be on the issuer's host; an allow-list is a deferred follow-up.
