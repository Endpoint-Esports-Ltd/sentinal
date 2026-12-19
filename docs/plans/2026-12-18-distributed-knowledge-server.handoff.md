# Handoff — Distributed Knowledge Server

Status: VERIFIED

Updated: 2026-12-18 · Master: `docs/plans/2026-12-18-distributed-knowledge-server.md` · Branch: `distributed-knowledge`

## State

Waves 1 and 2 are merged and VERIFIED (5 of 10 phases). `spec_master_audit` agrees: the 5 merged children are VERIFIED and ticked, and the remaining 5 are PENDING stubs.

| Phase | Merge commit | Notes |
| ----- | ------------ | ----- |
| 1 Portable project id | `b9ac447` | All ports stripped; `pid1r_` ids portable + `forkAmbiguous`; no zero-remote trust of `.sentinal/project-id` |
| 3 Auth & tenancy | `5f7ffca` | `Principal.grants` + `can()`; `tokensFileState()`; `resolveGrants` seam; `src/knowledge/auth/fake-idp.ts` for tests |
| 9 Retrieval core + eval | `3af0d90` | transformers v3 3.8.1 recipe (`deps/hf3`, throwing sharp stub); synthetic eval corpus + gate |
| 2 Protocol + server core | `7a4f5ba` | Postgres FORCE RLS; in-process embedder (Worker panics); polling instead of LISTEN; `serve --role all\|api\|embed` |
| 10 Local retrieval upgrade | `20c43e2` | V16; v2 vectors + resumable re-embed; per-query fusion weights; private nDCG .374 → .897 (keyword-only .867) |

Merged-tree check after Wave 2 (`be53d12`):
- tsc and the plugin typecheck are clean.
- ESLint is clean on tracked files.
- 2750 tests pass, 0 fail (retrieval, knowledge, memory, sidecar, project, cli, eval).

The git-ignored `.sentinal/spike-embed-2026-12-18/` holds the embedding spike's scripts and the PRIVATE evalset. Never commit it. Its scripts fail lint and prettier; exclude them with `--ignore-pattern` when linting locally.

## Hold (lifted)

**Do not start any new workers until the user confirms the Sentinal fix for issue #20 is installed.** On OpenCode 2, `orca_*` MCP tools used the shared `opencode serve --service`'s `ORCA_TERMINAL_HANDLE`, so runs bound to the wrong terminal.

Before dispatching, check that `orca_status` shows the same handle as `echo $ORCA_TERMINAL_HANDLE` in the coordinator's shell. Orca run `run_fb1ac3664f14` is bound to the coordinator terminal and has no active dispatches. Its objective still names Wave 1, which is harmless.

## Next: Wave 3 (Phases 4 and 5)

Dispatch both phases in parallel as Orca workers, the same way as Waves 1 and 2:
- `orca_dispatch` with `prepare-child` worktrees, base `distributed-knowledge`.
- `worktree_ensure` (owner external).
- `orca_start` (agent opencode, pre-warmed).

Each brief must say:
- Run `/spec` on the stub.
- Send the plan for approval with `ask`.
- Implement with TDD.
- Verify in full, including code review.
- Commit the plan with its `.spec-review.json`.
- Modify only the phase's own files.
- Do not merge, push or edit the master plan.
- No commands that need a permission prompt (no `pkill -f`; stop processes by PID or run them under `timeout`).
- Run migrations and re-embeds only on DB copies; never touch `~/.sentinal/memory.db`.

Plan approvals: approve plans within D1–D11 and the File ownership table; escalate deviations or added scope to the user.

- **Phase 4: server specs, notifications, shared memory + HA.**
  - Owns `src/knowledge/server/**`, new files in `src/knowledge/protocol/`, `src/cli/commands/knowledge-server*.ts`, `tests/load/**`.
  - Carry-overs in its stub:
    - Tokens-file metric and readiness.
    - A real-Zitadel introspection check.
    - Admin purge of private rows; the commit LSN.
    - A p99 SLO gate measured on split api/embed replicas (Phase 2 measured 200–244 ms on a combined replica, against a 22–25 ms baseline).
    - **Binding:** a server freshness profile like `LOCAL_FRESHNESS`, and adopting `src/retrieval/fusion.ts` per-query weights, then rerunning the server eval parity against Postgres.
- **Phase 5: client remote backend.**
  - Owns `src/knowledge/client/**`, new protocol files, `src/sidecar/memory-routes.ts` (+ new sidecar modules), `src/memory/migrations*.ts` (V17), `maintain-mcp-tools.ts`, `related-search.ts`.
  - Carry-overs in its stub:
    - `SENTINAL_PROJECT_ID` applies only to the launch project.
    - Record usage from hook callers of `/memory/search`.
    - Build on the V16 and v2 vector schema.

Then:
- **Wave 4:** Phases 6 and 7. Phase 6 carry-overs: split `src/memory/shared.ts` (410 lines); the doctor warning for the v3 embedder and re-embed status. Phase 7 carry-over: default HA topology with separate api and embed replicas.
- **Wave 5:** Phase 8.

## Merge procedure (per finished phase)

1. The child plan reads `Status: VERIFIED` and its `.spec-review.json` exists in the phase worktree.
2. `git diff --name-only distributed-knowledge...HEAD` shows only the phase's own files. Scan the diff for private content: personal paths, and the private evalset's queries.
3. `worktree_sync` → `orca_release` (also close a Sentinal pre-warmed worker terminal that answers `retained`) → `orca_remove_worktree`.
4. Tick the master plan's Progress Tracking and the Completed count; add carry-overs to later stubs; commit.
5. At the end of a wave: typecheck, lint and test the merged tree, then `spec_master_audit`.

## Lessons from Waves 1–2

- If a `worker_done` is consumed elsewhere, it shows up as `active_dispatches` dropping with no report. Confirm with `orca orchestration worker-show --dispatch <id> --json` and `orca orchestration inbox --terminal run:<run> --full --json`.
- An already-answered question fails with `answer_conflict`; correct it with `orca orchestration send --to dispatch:<id>`.
- The Orca CLI prints several pretty-printed JSON documents; parse the last one.
- Workers can stall behind a hung test run (seen: re-embed loop) or a permission prompt. Reject the prompt with `orca terminal send --terminal <h> --text $'\x1b'`, then message the worker.
- Restarting the OpenCode service kills workers' model processes (exit 143). They resume when messaged.

## Wave 3 dispatched (2026-12-18, after Sentinal 1.49.2 fixed #20)

- Phase 4: task `task_4ad3c5f7f4e2`, dispatch `ctx_12da1ab3fa2b` (started via `--agent` fallback; its terminal is Orca's own).
- Phase 5: task `task_65930330a082`, dispatch `ctx_919b30dc88a5` (pre-warmed).
- The MCP servers' own `ORCA_TERMINAL_HANDLE` is stale, so pass `coordinator_handle` (the shell's `$ORCA_TERMINAL_HANDLE`) to every `orca_*` call.

## Wave 3 progress

- Phase 5 merged `3befb99`: V17 outbox and cache, D10 resolution and locate, write-through, SWR context, team visibility, local-mode invariance. Full suite: 5961 pass, 0 fail. Its approved out-of-ownership edits: sidecar server/shutdown/session-routes wiring, `recordUse` in the hook callers, and `SCHEMA_VERSION` 17 in `src/memory/types.ts`.
- Phase 4 merged `deb942a`. It added server specs, notifications, shared memory, team endpoints, namespaces/aliases/tokens admin CLI, static + OIDC auth, caching, BM25 keyword rank, the k6 load suite, the recall canary and HA guards. The full suite with Postgres had 6167 pass, 0 fail.
  - Search quality: on the synthetic corpus the server ≥ local on every set. On the private corpus every gap is within its CI; sessions sit at the boundary, CI [−.092, .000].
  - Search SLOs fail on a shared laptop. User decision: accept and defer. See the master plan's "Deferred follow-ups"; Phase 7 re-measures on dedicated hardware.
  - Fixed: `POST /observations` hung on a `--role all` replica (a plain pooled `Bun.SQL` query under event-loop stalls). Guards added: `WRITE_TIMEOUT_MS` (503 `WRITE_TIMEOUT`) and a shutdown force-exit.
  - At merge the coordinator wired `server-*` and `client-config` into `src/knowledge/protocol/index.ts`, and added carry-overs to Phase 6, 7 and 8.
- Wave 3 is complete. Next: the merged-tree checks, `spec_master_audit`, then Wave 4 (Phases 6 and 7).
- Lesson: when a worker ends its turn, Orca reloads the shared OpenCode service, which interrupts the coordinator's in-flight tool calls. After a `worker_done`, re-check `worker-show` (release may already be done) and re-ack with an explicit `run_id`.

## Wave 4 dispatched (2026-12-18)

- Phase 6: task `task_73692f767534`, dispatch `ctx_638d2efbe47d`, Sentinal pre-warmed terminal `term_ecb69b6b-ddd7-49e7-968a-cab01b29bfa7`.
- Phase 7: task `task_e5e9256d07a8`, dispatch `ctx_e55eea37a4da`, Sentinal pre-warmed terminal `term_bc7d7310-1dd5-4b20-b868-7d6701089c10`.
- Merged-tree check after Wave 3 (`71916b0`): tsc, the plugin typecheck and ESLint are clean; 3443 pass, 65 skip (Postgres), 0 fail; `spec_master_audit` agrees (7/10).

## Wave 4 progress

- Phase 7 merged `fa6a6b4`: image with the model baked in (works offline); compose (split api/embed, Caddy TLS, Postgres+pgvector); Helm chart (migrate hook, PDB, HPA, canary CronJob, opt-in ServiceMonitor, no default credentials); `deploy.yml` CI; a release image job that pushes only when the repo variable `KNOWLEDGE_IMAGE_PUSH` is `true`; actions pinned to exact commits. Full suite 6310 pass, 0 fail; deploy tests 96 pass.
  - The load test on isolated cpusets fails search, write ack during a burst, and embedding lag. Recorded under "Deferred follow-ups".
  - The coordinator changed the embed default `EMBED_THREADS` from 0 to 2, with a 2-CPU request (`23479b5`). `0` oversubscribes a CPU-limited container: lag p95 28.4 s, against 0.86 s with 2 threads.
  - There was no live Kubernetes install (no suitable cluster), and nothing was pushed.
- Phase 6 is still implementing (plan approved with D2 changed to a V18 migration).
- Phase 6 merged `1102a34`:
  - Sync of specs, notifications and shared memory.
  - V18 tables for sync state.
  - The drain-time scope re-check, with dead letters.
  - The `knowledge` CLI, with OIDC device login.
  - Remote maintain, the doctor knowledge checks, and the `shared.ts` split.
- Wave 4 is complete. Merged-tree check:
  - tsc, the plugin typecheck and ESLint are clean.
  - Prettier flags only the git-ignored spike scripts.
  - Full `bun test`: 6510 pass, 73 skip, 0 fail.

## Wave 5 dispatched (2026-12-18)

- Phase 8: task `task_262181eea014`, dispatch `ctx_e6dd0a089ceb`, Sentinal pre-warmed terminal `term_972a60bb-e8a8-4dc6-82c6-8f4995cff833`. Its brief forbids self-approval: the Phase 6 and 7 workers self-approved when the `ask` timed out.
- After Phase 8 comes master verification: the full checks, `spec_master_audit`, and one opt-in knowledge E2E run. Then ask the user before setting the master plan VERIFIED.

## Wave 5 merged

- Phase 8 merged `3092b0d`:
  - Opt-in knowledge E2E (`bun run e2e:knowledge`): 34 pass, 0 fail across 7 files. One `it.failing` case pins "CLI ignores the D10 hard error for project-local server keys".
  - Client guide with a Limits section, README updates, and generic placeholders in the ops guide.
  - New rule `.sentinal/rules/sentinal-knowledge-server.md`.
- OpenCode 1 is covered by a bundle smoke only, not a real binary.
- Next: master verification, then ask the user before setting the master plan VERIFIED.

## Master verification (2026-12-19)

- Checks on `22b5745`, all passing:
  - `bun install --frozen-lockfile` and `embed-assets`.
  - tsc, the plugin typecheck and ESLint: clean. Prettier flags only the git-ignored spike scripts.
  - `build:cli`: 1.49.1.
  - Full `bun test`: 6510 pass, 73 skip, 0 fail.
  - `spec_master_audit`: PASS, 10/10.
  - `bun run e2e:knowledge`: 34 pass, 0 fail across 7 files (96 s). No `phase8-` containers or volumes were left.
- Waiting for the user to approve setting the master plan VERIFIED and deleting the scheduled check.

## Done (2026-12-19)

- Follow-up 8 fixed before closing, at the user's request (`86e43a7`): `knowledge servers` reports a forbidden or invalid project-local `knowledge.json` and exits 1, and the E2E case is a normal `it()` again.
- Final checks:
  - Full `bun test`: 6512 pass, 73 skip, 0 fail.
  - `e2e:knowledge`: 34 pass, 0 fail.
  - typecheck and the plugin typecheck: clean.
- Master plan set to VERIFIED. The scheduled Orca check was deleted.
- The remaining deferred follow-ups are in the master plan.
