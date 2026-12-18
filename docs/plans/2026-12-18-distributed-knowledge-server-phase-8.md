# E2E Ephemeral-Agent Proof + Docs Implementation Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 5

## Summary

**Goal:** Prove the master plan's goal end to end — ephemeral agent jobs with fresh homes and different checkout paths of the same origin share memory through a real knowledge server on Postgres — across routing, team, outage, killed-job and security scenarios and all three targets, then document it for users (README, client guide) and Sentinal developers (`.sentinal/rules`).
**Context:** Master plan `docs/plans/2026-12-18-distributed-knowledge-server.md` (D1–D11, cross-phase contracts, Deferred follow-ups). Builds on Phases 1–7, 9, 10 (all merged; branch `distributed-knowledge` at `f1a6b80`).
**Dependencies:** Phases 6, 7
**Architecture:** An opt-in E2E suite under `tests/e2e/knowledge*`. A small harness (`tests/e2e/knowledge/`) starts a `phase8-`-named pgvector container, runs the **real** server CLI (`knowledge-server migrate|serve|tokens|namespaces|projects`) as child processes, and models every agent job as an isolated sandbox (`tests/e2e/harness/sandbox.ts`) running the **compiled** `dist/sentinal`: MCP server + autostarted sidecar, Claude Code hook CLI, and the `sentinal knowledge …` client CLI. A test-only fault proxy and a test-only device-flow IdP make WRITE_TIMEOUT and OIDC scenarios deterministic. OpenCode 2 is driven for real (cached `@opencode/cli@2.5.1` + fake model, existing harness); OpenCode 1 through its built bundle.
**Tech Stack:** Bun 1.3.10 / bun:test, Docker (`pgvector/pgvector:pg17`, already present locally), compiled `dist/sentinal`, `@huggingface/transformers` 3.8.1 + `Xenova/gte-small` q8 (server only), OpenCode 2.5.1.

## Scope

### In Scope (the stub's Scope and every Carry-over section — binding)

- **Ephemeral jobs:** job A (fresh `SENTINAL_HOME`, clone at path X) records memory; job B (another fresh home, clone of the same origin at path Y) recalls it at session start (`hook shared memory-restore`) and through `memory_search` (MCP).
- **Routing/namespaces:** two orgs' origins → two namespaces on one server, and (variant) → two servers via `match`; a token granted only `endpoint` cannot read `hcd` (404 parity with an unknown id, client stays local-only); admin `projects move` and clients keep working with no config change; discovery via `locate` with no `match` config; an ambiguous project stays local-only with exactly one notification and `knowledge push --non-interactive` reports it unresolved; an unassigned project matching two namespaces' rules gets 409 `PROJECT_UNASSIGNED`; a project-local `.sentinal/knowledge.json` with `url` is a hard error.
- **Team (D11):** A's auto-captured error (`hook shared tool-failure-observer`) is private (A recalls it, B does not); A's `memory_save` decision is visible to B with author A; `sentinal knowledge promote` makes A's private row visible to B; absolute paths from A's clone arrive repo-relative and B's identical observation dedupes into A's (one server row).
- **Outage:** server stopped during job A → writes go to the outbox → server back → `sentinal knowledge flush` exits 0, no duplicates (Postgres count). **Phase 4 carry-over:** a write answered 503 `WRITE_TIMEOUT` after the server committed is retried with the same uid without duplicating.
- **Killed job:** job A SIGKILLed mid-session (no session-end). With `SENTINAL_KNOWLEDGE_OUTBOX_DIR` on a surviving dir, the next `flush` from a fresh home delivers everything; without it, write-through already delivered the pre-kill writes.
- **Security (Phase 6 carry-over):** queue writes, then change the route (url), the static-token identity (other subject) or the login identity (other subject/tenant) → `flush` dead-letters them and `knowledge dead-letters` shows ids and counts only (no content); an OIDC refresh of the same identity still drains.
- **Dual target:** Claude Code hooks (real hook CLI), OpenCode 2 engine (real OpenCode 2.5.1, fake model) and OpenCode 1 engine (built V1 bundle) all reach the remote server through the sidecar with **no adapter change**.
- **Docs:** README section; `docs/knowledge-server.md` (client guide: env vars, `knowledge.json` servers, discovery, login, team defaults, flush on teardown, Multica-style job recipe, both setups' client samples, link to the operator guide, honest limits from the master's Deferred follow-ups incl. the OIDC allow-list); `.sentinal/rules/sentinal-knowledge-server.md` (architecture, contracts, gotchas, the HA.md `Bun.SQL` rule: no plain pooled queries on hot paths — `sql.begin` / `withScope` only); updates to `sentinal-mcp-servers.md`, `sentinal-sidecar.md`, `sentinal-project.md`, `sentinal-testing.md`.
- **Phase 7 carry-over:** the sign-in step in `docs/knowledge-server-operations.md` becomes `sentinal knowledge login` (cross-reference edit only).

### Out of Scope

- Any product change (`src/**`, `deploy/**`, `targets/**`). A product bug the E2E finds goes to the coordinator with a minimal repro; its scenario is marked `test.failing` with the issue reference until fixed (never silently fixed).
- Fixing the Deferred follow-ups (search SLOs, write ack burst, filtered vector candidates, session recall boundary, usage endpoint, writable-namespace listing, OIDC allow-list) — documented only.
- The compose stack as the E2E server (see Deviation 1). A live Kubernetes install. Pushing images.
- The master plan and the handoff note.

## Deviations (need coordinator approval)

1. **E2E server = direct `serve` from source, not the compose stack.** The carry-over allows either. `bun src/cli/index.ts knowledge-server serve` (source, because the compiled binary cannot bare-import the external `@huggingface/transformers`; the server is not the artifact under test here — the client binary is) against a `phase8-knowledge-pg` container. Reason: no image build per run, a fixed loopback port that survives a server restart (outage scenario), and real PIDs to stop. Phase 7's `deploy/tests/compose-smoke.test.ts` already covers the compose stack. The real model is downloaded **once** into `$TMPDIR/sentinal-e2e-knowledge-models` (override `SENTINAL_E2E_KNOWLEDGE_MODEL_CACHE`) — the first run needs network; nothing is read from or written to the real `~/.sentinal`.
2. **No `package.json` script** (not a Phase 8 file). The suite is opt-in by name (`*.e2e.ts`, never in the default `bun test`) **and** by `SENTINAL_E2E_KNOWLEDGE=1` (skips with a reason without it or without Docker). Run command documented in the rule (from the repo root, the glob is expanded by the shell): `bun run build:cli && SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-*.e2e.ts`. When the model cannot be downloaded on the first run, the suite skips with that reason. If you prefer an `e2e:knowledge` script, approve the one-line `package.json` edit.
3. **Test-only fault proxy and device-flow IdP** in `tests/e2e/knowledge/`. The WRITE_TIMEOUT carry-over needs "server committed, client saw 503" deterministically; a tiny reverse proxy forwards the first `POST …/observations`, waits for the server's 201, and answers `503 {"error":"WRITE_TIMEOUT"}`. The OIDC scenarios need a device-flow + JWKS IdP over HTTP; it reuses `signJwt`/`generateSigningKey` from `src/knowledge/auth/fake-idp.ts` (test support, imported read-only).
4. **OpenCode 1 smoke through the built bundle.** No OpenCode 1 binary is installed (the machine runs 2.6.4; the V2 harness caches 2.5.1). The V1 smoke loads `targets/opencode/dist/sentinal.mjs` (`bun run build:opencode` output) in a sandboxed `bun` subprocess with a mock ctx and fires `session.created` + a thrown-tool `message.part.updated`; it asserts the remote memory lands in `compact-state.json` and the failure reaches the server. OpenCode 2 is driven for real.
5. **Doc sample names.** Phase 7's operator samples use `endpoint-esports-ltd`/`hcd` origins; your rule asks for placeholders. The client guide mirrors the operator samples' **structure and keys** (server names `endpoint`/`hcd`, namespaces `endpoint`/`hcd`, `tokenEnv`/`login`/`match`/`defaultNamespace`) with placeholder hosts/orgs (`knowledge.example.com`, `github.com/acme/*`, `github.com/globex/*`), and says so. I do not edit the operator samples (not my file beyond the sign-in step).
6. **`sentinal-testing.md`** (owned via `.sentinal/rules/**`) gains a short "knowledge E2E" section; not named in the stub, listed for transparency.

## Approval (2026-12-18)

Sent with `ask` (msg_5f9bf05462d4). Orca first reported the coordinator stopped (msg_9c5db6295254); the coordinator then answered (msg_cbf44fe67975): **APPROVED with these answers (binding):**

1. Direct `serve` against a `phase8-` Postgres approved. The first-run model download must **skip with a clear reason when offline**, never fail silently.
2. Add **one** `package.json` script, kept out of the default `e2e` script: `"e2e:knowledge": "bun run build:cli && SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge*.e2e.ts"` (glob adjusted to what bun accepts). That line is the only `package.json` change.
3. Fault proxy + device-flow IdP approved, test-only under `tests/e2e/`; importing `fake-idp.ts` helpers is fine.
4. OpenCode 1 bundle smoke approved; the report **and** the docs say it is a bundle smoke, not a real binary.
5. **CHANGED:** also replace the org names in `docs/knowledge-server-operations.md`'s **samples** with the same placeholders (`acme`/`globex`, `*.example.com`), so both guides match. The edit of that file is the sign-in step + its samples, nothing else. The Dockerfile's `image.source` label stays.
6. `sentinal-testing.md` section approved.

Also: product bugs → coordinator via `ask` with a minimal repro; a `test.failing` case names its follow-up; the guides state the master plan's Deferred follow-ups plainly.

## Context for Implementer

- **Patterns to follow:**
  - Sandbox: `tests/e2e/harness/sandbox.ts` (`createSandbox`, `assertEnvContained`, `snapshotRealDirs`/`assertNoRealEscape`, `cleanup()` throws on survivors); MCP: `tests/e2e/harness/mcp-client.ts` (`McpTestClient(env)`); sidecar E2E shape: `tests/e2e/sidecar-memory.e2e.ts`.
  - OpenCode 2: `tests/e2e/harness/opencode-v2.ts` (`ensureOpenCodeV2`, `startFakeModel`, `configureFakeProvider`, `startServer`, `linkSentinalBin`) and `tests/e2e/opencode-v2.e2e.ts:159-260` (sandbox wiring, `createSession`, `settle`).
  - In-process client E2E to mirror (same flows, now out of process): `src/knowledge/client/e2e.test.ts`, `sync-e2e.test.ts`, `pg.test.ts`, `security.test.ts`.
  - Postgres roles: `src/knowledge/server/testing/pg-harness.ts` (owner role runs migrations, non-owner app role serves; `serve` refuses superuser/BYPASSRLS/owner).
  - Server CLI: `src/cli/commands/knowledge-server-subcommands.ts` (`serve`, `migrate`), `knowledge-server-tokens.ts` (`tokens create --file --id --subject --scope --namespace`), `knowledge-server-admin.ts` (`namespaces create|set-rules --origin`, `projects assign|move|list`; admin runs as the app role with `DATABASE_URL`).
  - Client CLI: `src/cli/commands/knowledge.ts` (`servers|assign|status|flush|promote|dead-letters|push|login|logout`).
- **Conventions:** `*.e2e.ts` test files (excluded from `bun test`), explicit `./` paths; helper `.ts` files need `RED_CONFIRMED` before writing (TDD guard); every spawn's env passes `assertEnvContained`; Docker resources named `phase8-*` only; stop processes by recorded PID (SIGTERM → SIGKILL), long commands under `timeout`; prettier on touched files.
- **Key facts:**
  - Server env prefix `SENTINAL_KNOWLEDGE_SERVER_` (`DATABASE_URL`, `MIGRATE_DATABASE_URL`, `APP_ROLE`, `PORT`, `BIND`, `AUTH`, `TOKENS_FILE`, `OIDC_*`, `MODEL_CACHE`, `WRITE_TIMEOUT_MS`); `/readyz` waits for the model.
  - Client env: `SENTINAL_KNOWLEDGE_URL|_TOKEN|_TOKEN_FILE|_NAMESPACE|_MODE|_CONFIG|_OUTBOX_DIR`; `knowledge.json` in `$SENTINAL_HOME`. `http://` is accepted only on loopback (client urls, OIDC issuer).
  - Server tables: `observations`, `project_assignments`, `namespaces`, `namespace_rules`, … — duplicate checks query `observations` as the superuser.
  - Handles ≥ 2^40 are the ids callers see for routed rows; `knowledge promote <id>` takes one.
  - Hooks fall back to a **local** `MemoryStore` when the sidecar is not running, so every job starts its sidecar (MCP client connect, or `sentinal sidecar start`) before driving hooks.
- **Env scrubbing (plan review must-fix 1):** `createSandbox` copies the developer's whole env (`sandbox.ts:223`) and `assertEnvContained` checks only the home variables. `job.ts`/`server.ts` therefore delete every inherited `SENTINAL_KNOWLEDGE_*`, `SENTINAL_PROJECT_ID`, `DATABASE_URL`, `PG*` and `OPENCODE*` variable before setting their own, and `assertKnowledgeEnvContained(env)` (in `gate.ts`) refuses any knowledge/database URL that is not loopback and any outbox/token/config path outside the temp root. Every custom spawn (server, admin CLI, OpenCode 1 subprocess, OpenCode 2 server) calls `assertEnvContained` + `assertKnowledgeEnvContained` first.
- **Gotchas:** a hook in a sandbox needs `cwd` = the clone; `sb.run` defaults to `<home>/work`. `dist/sentinal` must be fresh (`bun run build:cli`) or the harness throws. The V2 OpenCode harness drops `OPENCODE*` env vars. Docker `--rm` + explicit `docker rm -f phase8-…` on teardown; never `prune`.

## Runtime Environment

- **Postgres:** `docker run -d --rm --name phase8-knowledge-pg -e POSTGRES_PASSWORD=<generated> -p 127.0.0.1:<free>:5432 --tmpfs /var/lib/postgresql/data pgvector/pgvector:pg17` (no volume, no network). Removed by name on teardown; one container per test file (each file is self-contained).
- **Server:** `bun src/cli/index.ts knowledge-server migrate` (owner) then `… serve` (app role) on `127.0.0.1:<fixed free port>`; health `GET /readyz` 200; restart = SIGTERM by PID, start again on the same port.
- **Clients:** `dist/sentinal` in sandboxes; sidecars autostarted, killed by the sandbox teardown (pidfile + env-match).

## Assumptions

- `serve` from source resolves `@huggingface/transformers` from the repo's `node_modules` (bare import, `native-deps.ts:243`) — Task 2.
- A sidecar autostarted by the MCP client inherits the sandbox's `SENTINAL_KNOWLEDGE_*` env and routes remotely (`src/sidecar/knowledge-context.ts`) — Tasks 3–7.
- `tool-failure-observer` with a `PostToolUseFailure` Bash payload produces an auto-captured `error` observation that the client sends `private` (D11 defaults) — Task 4.
- `outbox.db` under `SENTINAL_KNOWLEDGE_OUTBOX_DIR` holds complete payloads + bindings, so a fresh home can drain it while the clone still exists (`outbox.ts:315`, V18 DDL) — Task 5.
- The fake model of `opencode-v2.ts` can complete a turn with a throwing tool call and the V2 engine restores memory on `session.created` (`src/opencode/engine/lifecycle.ts:191`) — Task 6.

## Testing Strategy

- **Harness self-tests** (`tests/e2e/knowledge/harness.spec-e2e.ts`, no Docker): container-name guard (refuses non-`phase8-` names), fault proxy forward/503 behaviour, IdP device flow + refresh + JWKS signature, free-port helper.
- **Scenario E2E** (Docker + model, opt-in): one file per scenario family, each with its own container and server(s); every `afterEach`/`afterAll` asserts `assertNoRealEscape` and that no `phase8-` container remains.
- **Exclusion check (both halves, per `sentinal-bun-e2e-discovery`):** a name only in a knowledge E2E matches 0 tests in the default `bun test`.
- **Regression:** full `bun test`, `bun run typecheck`, `bun run typecheck:plugin`, `bun run lint`, prettier on touched files.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| E2E touches the real `~/.sentinal` | Low | High | Sandbox env contained + `assertNoRealEscape` after every test; server gets its own temp `SENTINAL_HOME`/`HOME` |
| Leaked containers/processes | Medium | Medium | `phase8-` names only, `docker rm -f` by name in `afterAll` + a final assertion; PIDs recorded; sandbox `cleanup()` throws on survivors |
| Model download unavailable (offline) | Low | Medium | Cached dir reused; skip with a reason when the first warm-up fails offline |
| Scenario hangs (drain, settle) | Medium | Medium | Per-test timeouts; every child under a deadline; `timeout` on CLI calls |
| A product bug blocks a scenario | Medium | Medium | `test.failing` + escalation with repro; never fixed in `src/` |
| Session-start restore never shows remote memory because the sidecar was not yet up | Medium | Medium | Jobs start the sidecar first and wait for `/health` |

## Pre-Mortem

1. **B "recalls" A's memory from a local DB, not the server** (Task 3) — e.g. the hook fell back to a direct `MemoryStore` or both homes shared a DB. → Trigger: B's `memory.db` contains A's title before B's first remote read, or the server's `observations` count is 0. Assert both homes are distinct and the server row exists.
2. **The "no duplicates" assertions pass trivially** (Task 5) because nothing reached the server. → Trigger: Postgres `count(*)` for the uid is 0 rather than 1. Always assert `= 1`, never `≤ 1`.
3. **Dead-letter scenario passes because the server was unreachable** (Task 5), not because of the binding check. → Trigger: `knowledge dead-letters` lists 0 while `flush` still reports remaining. Assert the dead-letter count and that the server is healthy during the flush.

## Execution Waves

Single worker; tasks run in order. Waves group dependency levels.

**Wave 1** — harness: Task 1 (Docker Postgres + server CLI wrappers + jobs), Task 2 (fault proxy + test IdP + harness self-tests).
**Wave 2** — scenarios: Task 3 (ephemeral A/B + Claude Code hooks), Task 4 (team), Task 5 (outage, WRITE_TIMEOUT, killed job, security/dead letters), Task 6 (OpenCode 1/2 smoke), Task 7 (routing/namespaces/discovery).
**Wave 3** — docs: Task 8 (README + client guide + ops cross-reference), Task 9 (`.sentinal/rules`).

## Goal Verification

### Truths

1. `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-*.e2e.ts` passes (or every failing case is a `test.failing` tied to an escalated product bug) and leaves `docker ps -a --filter name=phase8-` empty.
2. `bun test --test-name-pattern "job B recalls job A"` in the default suite matches 0 tests (opt-in exclusion).
3. `tests/e2e/knowledge-ephemeral.e2e.ts` asserts B finds A's memory via `memory-restore` output **and** `memory_search`, with distinct `SENTINAL_HOME`s and clone paths.
4. `tests/e2e/knowledge-outage.e2e.ts` asserts a Postgres `count(*) = 1` per uid after the WRITE_TIMEOUT retry and after `knowledge flush`.
5. `docs/knowledge-server.md` links `knowledge-server-operations.md` and contains both client samples (`"defaultNamespace"` and two `"match"` entries) and a "Limits" section naming the OIDC allow-list.
6. `docs/knowledge-server-operations.md` contains `sentinal knowledge login`.
7. `.sentinal/rules/sentinal-knowledge-server.md` contains `sql.begin` and `withScope`.

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `tests/e2e/knowledge/pg.ts` | `phase8-` Postgres container lifecycle | `startPhase8Postgres`, `PHASE8_PREFIX` |
| `tests/e2e/knowledge/server.ts` | migrate/serve/restart/stop + tokens/admin CLI | `createKnowledgeServer` (`start`/`stop`/`restart`, `createToken`, `admin`/`adminOk`) |
| `tests/e2e/knowledge/job.ts` | an ephemeral agent job (sandbox + clone + MCP/hooks/CLI) | `createJob` |
| `tests/e2e/knowledge/mcp.ts` | MCP over stdio with the job's env and cwd | `JobMcp` |
| `tests/e2e/knowledge/proxy.ts` | fault proxy (down / WRITE_TIMEOUT) | `startFaultProxy` |
| `tests/e2e/knowledge/idp.ts` | device-flow + JWKS test IdP | `startDeviceIdp` |
| `tests/e2e/knowledge-*.e2e.ts` | the scenarios | — |
| `docs/knowledge-server.md` | client guide | — |
| `.sentinal/rules/sentinal-knowledge-server.md` | developer rule | — |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `tests/e2e/knowledge/job.ts` | `tests/e2e/harness/sandbox.ts` | sandbox per job | `createSandbox` |
| `tests/e2e/knowledge/server.ts` | `src/cli/index.ts` | real server CLI | `knowledge-server` |
| `tests/e2e/knowledge-outage.e2e.ts` | client CLI | flush | `"knowledge", "flush"` |
| `docs/knowledge-server.md` | `docs/knowledge-server-operations.md` | link | `knowledge-server-operations.md` |

## Progress Tracking

- [x] Task 1: Postgres/server/job harness (Wave 1)
- [x] Task 2: Fault proxy + test IdP + harness self-tests (Wave 1)
- [x] Task 3: Ephemeral jobs A/B + Claude Code hook path (Wave 2)
- [x] Task 4: Team scenario (D11) (Wave 2)
- [x] Task 5: Outage, WRITE_TIMEOUT, killed job, security dead letters (Wave 2)
- [x] Task 6: OpenCode 1/2 engine smoke (Wave 2)
- [x] Task 7: Routing, namespaces, discovery (Wave 2)
- [x] Task 8: README + client guide + ops sign-in cross-reference (Wave 3)
- [x] Task 9: Developer rules (Wave 3)

**Total Tasks:** 9 | **Completed:** 9 | **Remaining:** 0

## Implementation Tasks

### Task 1: Postgres / server / job harness

**Objective:** Reusable, leak-proof building blocks for every scenario.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `tests/e2e/knowledge/pg.ts`, `tests/e2e/knowledge/server.ts`, `tests/e2e/knowledge/job.ts`, `tests/e2e/knowledge/gate.ts`

**Key Decisions / Notes:**

- `gate.ts`: `knowledgeE2eSkip()` → reason string when `SENTINAL_E2E_KNOWLEDGE` ≠ `1`, Docker is unreachable, or `pgvector/pgvector:pg17` is missing (no implicit pull unless `SENTINAL_E2E_KNOWLEDGE_PULL=1`).
- `pg.ts`: random password, `phase8-knowledge-pg-<short uuid>` name; creates owner + app roles and one database per server (`createDatabase(name)`); `dispose()` = `docker rm -f <name>`; refuses any name without the `phase8-` prefix.
- `server.ts`: spawns `bun src/cli/index.ts knowledge-server …` in its own sandbox env (`HOME`/`SENTINAL_HOME` temp, `MODEL_CACHE` shared cache), records PID, waits for `/readyz`, `stop()` SIGTERM→SIGKILL by PID, `restart()` on the same port; `tokens(…)` and `admin(…)` wrap the tokens/namespaces/projects CLI; `sql(q)` runs a superuser query via `Bun.SQL`.
- `job.ts`: `createJob({origin, clonePath, env, servers?})` → sandbox + `git init` + `remote add origin` (no network), optional `knowledge.json`; methods `mcp()`, `hook(scope, name, payload)`, `cli(args)` (under a timeout), `startSidecar()`/`health()`, `kill9()` (SIGKILL the job's MCP + sidecar PIDs, no session-end), `cleanup()`.

**Definition of Done:**

- [ ] Used by Tasks 3–7; teardown leaves no `phase8-` container and no sandbox process
- [ ] No diagnostics errors (`bun run typecheck` covers `src/**` only — check with `bunx tsc --noEmit -p` scoped or via `bun test` load)

**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-ephemeral.e2e.ts`

### Task 2: Fault proxy, test IdP, harness self-tests

**Objective:** Deterministic WRITE_TIMEOUT/outage and OIDC device flow, unit-tested without Docker.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `tests/e2e/knowledge/proxy.ts`, `tests/e2e/knowledge/idp.ts`, `tests/e2e/knowledge/harness.spec-e2e.ts`

**Key Decisions / Notes:**

- Proxy modes: `pass`, `down` (connection refused-equivalent: 502 / closed), `timeoutNextWrite` (forward, await 201, answer `503 {"error":"WRITE_TIMEOUT"}`); records forwarded writes.
- IdP: discovery (`issuer`, `jwks_uri`, `device_authorization_endpoint`, `token_endpoint`), device code auto-approved on the first poll, `refresh_token` grant, JWTs signed with `signJwt` carrying `sub`, tenant claim and namespace roles; `setIdentity({sub, tenant})` switches who logs in next.

**Definition of Done:**

- [ ] `bun test ./tests/e2e/knowledge/harness.spec-e2e.ts` passes with Docker stopped

**Verify:** `bun test ./tests/e2e/knowledge/harness.spec-e2e.ts`

### Task 3: Ephemeral jobs A/B + Claude Code hook path

**Objective:** The headline proof.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `tests/e2e/knowledge-ephemeral.e2e.ts`

**Key Decisions / Notes:**

- Server `AUTH=tokens`, token `agents` (write on `endpoint`), namespace `endpoint` with origin rule `github.com/acme/*`. Job A at `<tmp>/a/work/widgets`, job B at `<tmp>/b/src/widgets-checkout`; same origin `https://github.com/acme/widgets.git`.
- A: `memory_save` (team decision) through MCP; then A's home is deleted (ephemeral). B: start sidecar, `hook shared memory-restore` output contains A's title; `memory_search` finds it. Proof that B's answer came from the server: Postgres `count = 1` for A's uid; B's `memory.db` has no row with A's title before B's first remote read; B's results carry `author` `token:agents` (only the server sets it).
- Claude Code path covered here (real hook CLI: `memory-restore`, `session-start` digest).

**Definition of Done:** scenario passes; `assertNoRealEscape` clean.
**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-ephemeral.e2e.ts`

### Task 4: Team scenario (D11)

**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `tests/e2e/knowledge-team.e2e.ts`


- Tokens `alice`, `bob` (read+write on `endpoint`), created with `tokens create --subject alice|bob`, so authors are `token:alice` / `token:bob`. A: `tool-failure-observer` (Bash failure with an absolute path inside the clone) → private error; A's `memory_search` finds it, B's does not. A: `memory_save` decision → B sees it with author `token:alice`. `sentinal knowledge promote <handle>` by A → B sees the error. Path normalization: the server row's content has the repo-relative path, no `<tmp>` prefix. Dedupe: B saves the same observation (its own absolute path) → server `count(*)` for that signature stays 1.

**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-team.e2e.ts`

### Task 5: Outage, WRITE_TIMEOUT, killed job, security dead letters

**Dependencies:** Tasks 1, 2
**Wave:** 2

**Files:**

- Create: `tests/e2e/knowledge-outage.e2e.ts`, `tests/e2e/knowledge-security.e2e.ts`


- Outage: server stopped → A writes 2 rows (outbox, `knowledge status` shows them) → server restarted → `knowledge flush` exit 0 → each uid `count = 1`; a second flush sends 0.
- WRITE_TIMEOUT: client → proxy (`timeoutNextWrite`) → server; the first write is committed but answered 503. The proxy records request bodies: assert **two forwarded creates with the same uid** and Postgres `count = 1` (the HTTP client retries WRITE_TIMEOUT itself). **As measured (implementation):** the write-through call does not retry it; the write lands in the outbox and the replay (drain / `knowledge flush`) re-sends the same uid — the test asserts ≥ 2 forwarded creates, one uid, `count = 1`. Variant 2: the proxy answers 503 to every write until released, so the row lands in the outbox; release, `knowledge flush` → same uid forwarded again, `count = 1`.
- Killed job: (a) with `SENTINAL_KNOWLEDGE_OUTBOX_DIR=<tmp>/volume`, server down, A writes, `kill9()`, A's home deleted, server up; assert Postgres `count = 0` first, then a fresh home with the same outbox dir, **same URL and same token subject** (else the binding check dead-letters, which is the security test's outcome) runs `knowledge flush` → exit 0, `count = 1` per row, 0 dead letters; (b) without it, server up, A writes (write-through), poll Postgres until `count = 1` **before** `kill9()`, then assert it still holds and B recalls it.
- Security (`knowledge-security.e2e.ts`): queue writes (server down), then (i) repoint the url (a second server url), (ii) swap the static token to another subject, (iii) re-login through the test IdP as another subject, and (iv) another tenant → `flush` dead-letters; `knowledge dead-letters` output lists the expected ids and counts (asserted present) and none of the unique marker strings embedded in each queued row's title/content; the server is healthy during the flush (`/readyz` 200) and Postgres `count = 0` for the markers. (v) OIDC refresh of the same identity (short-lived access token) → drains.

**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-outage.e2e.ts ./tests/e2e/knowledge-security.e2e.ts`

### Task 6: OpenCode 1/2 engine smoke

**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `tests/e2e/knowledge-opencode.e2e.ts`


- OC2: existing V2 harness (installed plugin, fake model, `SENTINAL_KNOWLEDGE_*` in the server env); a session in a clone of the shared origin → `compact-state.json` carries A's remote memory (restore on `session.created`); a fake-model tool call that fails → the auto-captured error reaches the server (private, author = the job token). Skips with the harness's reason when the CLI cannot be installed.
- OC1: built `targets/opencode/dist/sentinal.mjs` in a sandboxed `bun` subprocess with a mock ctx (`SentinalPlugin`), same two assertions.
- "No adapter change" is verified at review time, not in the test: `git diff --stat f1a6b80..HEAD -- targets/ src/` must be empty for this phase (recorded in the report); the test only proves the paths work.

**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-opencode.e2e.ts`

### Task 7: Routing, namespaces, discovery

**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `tests/e2e/knowledge-routing.e2e.ts`


- One server, namespaces `endpoint` (`github.com/acme/*`) and `hcd` (`github.com/globex/*`): a writer token with both → each origin lands in its namespace (`projects list`). Token `endpoint-only` → its job on a globex clone: `memory_search` stays local-only; direct `GET …/observations` returns 404 `PROJECT_NOT_FOUND`, byte-identical to an unknown id.
- Move: `projects move <pid> hcd` (admin CLI); token with `*` keeps reading/writing with unchanged config.
- Two servers variant: `match` routes acme → server 1, globex → server 2 (two DBs, one container).
- Discovery: fresh home, both servers, no `match`; project assigned only on server 2 → `knowledge servers` shows server 2 + namespace via locate. Ambiguous (unassigned everywhere, no defaults) → writes stay local, exactly one notification in the session digest, `knowledge push --non-interactive` prints "unresolved".
- 409: namespaces with overlapping origin rules → direct `POST` returns 409 `PROJECT_UNASSIGNED` with `writableNamespaces`; the client keeps it local-only.
- Project-local `.sentinal/knowledge.json` with `url` → `knowledge servers` exits non-zero naming the key.

**Verify:** `SENTINAL_E2E_KNOWLEDGE=1 bun test ./tests/e2e/knowledge-routing.e2e.ts`

### Task 8: README + client guide + ops cross-reference

**Dependencies:** Tasks 3–7 (documents measured behaviour)
**Wave:** 3
**Files:**

- Modify: `README.md`, `docs/knowledge-server-operations.md` (sign-in step + sample org/host names only, approval 5), `package.json` (the one `e2e:knowledge` script, approval 2)
- Create: `docs/knowledge-server.md`

- Client guide sections: overview + link to the operator guide; quick start (env vars); `knowledge.json` (servers, `token|tokenEnv|tokenFile|login`, `match`, `defaultNamespace`, team defaults); routing + discovery (D10 order, project-local file rule); team use (authors, private/team, promote, path normalization); agent jobs (Multica-style recipe: env, outbox volume, `knowledge flush` on teardown, exit codes); humans (`knowledge login`); CLI reference; the two setups' samples; running the E2E; Limits (every Deferred follow-up, OIDC allow-list).

**Verify:** grep truths 5, 6; prettier check.

### Task 9: Developer rules

**Dependencies:** Tasks 3–7
**Wave:** 3
**Files:**

- Create: `.sentinal/rules/sentinal-knowledge-server.md`
- Modify: `.sentinal/rules/sentinal-mcp-servers.md`, `.sentinal/rules/sentinal-sidecar.md`, `.sentinal/rules/sentinal-project.md`, `.sentinal/rules/sentinal-testing.md`

- Architecture map (protocol/server/auth/client/retrieval), contracts (project id, namespace, uid idempotency, Principal, RLS, write path), HA.md `Bun.SQL` rule, client gotchas (handles, bindings/dead letters, local fallback of hooks, model never loaded in client mode), E2E how-to.
- `sentinal-mcp-servers.md`: memory tools' remote behaviour (visibility/author/handles, `memory_maintain` remote) — counts unchanged (verify against `src/mcp/server.test.ts`).
- `sentinal-sidecar.md`: knowledge client in the sidecar (`knowledge-context.ts`), routes that go remote, `/session` mirror bound, SIGTERM flush.
- `sentinal-project.md`: knowledge server in the overview/structure, schema V17/V18, `src/knowledge/`, `deploy/`.

**Verify:** grep truth 7; prettier check.
