# Knowledge Server (shared memory)

The knowledge server shares memory, spec history and notifications across checkouts, machines,
ephemeral agent jobs and teams. Master plan: `docs/plans/2026-12-18-distributed-knowledge-server.md`
(decisions **D1–D11**, cross-phase contracts, **Deferred follow-ups**). User docs:
`docs/knowledge-server.md` (client) and `docs/knowledge-server-operations.md` (operators).

## Architecture map

```
src/knowledge/
├── protocol/      # zod wire contracts shared by client and server (ids, observations, search,
│                  # specs, notifications, team, admin, errors, client-config = knowledge.json)
├── auth/          # Principal, static tokens file (sha256 only), OIDC (JWKS, introspection,
│                  # claims, discovery), authorize/can, 404-not-403 responses; fake-idp.ts (tests)
├── server/        # `sentinal knowledge-server serve|migrate|tokens|namespaces|projects|aliases|canary`
│   ├── routes/    # /v1/meta, /v1/locate, /v1/namespaces, /v1/projects/{pid}/observations|usage|
│                  # search|context|specs|…
│   ├── storage/   # contract + in-memory impl (tests) + pg/ (Postgres, RLS, HNSW, embed jobs)
│   ├── search/    # hybrid FTS + vector retrieval pipeline (SQL in storage/pg/search-*.ts)
│   ├── embed/     # embedder + queue (`--role embed|all`)
│   ├── project-access.ts  # D9 resolution: alias → rules → hint → single writable ns → 409/404
│   └── HA.md      # topology, drain, Bun.SQL rule, rate limits, read-your-writes
└── client/        # the sidecar's remote backend: config, resolve (D10), http(-transport),
                   # outbox + drain + bindings/dead letters, handles, cache, login, push, sync
src/sidecar/knowledge-context.ts   # one KnowledgeClient per SidecarContext (WeakMap)
src/cli/commands/knowledge*.ts     # client CLI (`sentinal knowledge …`) + server CLI
src/memory/migrations-v17.ts / -v18.ts   # local client tables
deploy/                            # image, compose, Helm (Phase 7)
```

The client lives **only in the sidecar**. Hooks, MCP tools and both OpenCode adapters keep calling
the sidecar; `knowledgeFor(ctx, project)` returns a route for a routed project, else `null` and the
caller takes its unchanged local path. With no server configured (or `SENTINAL_KNOWLEDGE_MODE=local`)
the client is disabled and does **no I/O** — local mode stays byte-identical.

## Contracts (do not break)

- **Project id (D6)** — `src/project/portable-id.ts`: `SENTINAL_PROJECT_ID` (launch project only)
  → trusted `.sentinal/project-id` → `origin` → only remote (`pid1_<sha256>`) → root commit
  (`pid1r_`, shared by forks) → path (`pidl_`, never sent). Every worktree/subdirectory resolves to
  its main checkout's id. Never send a path as a project key.
- **Namespace + assignment (D9)** — a project id belongs to exactly one namespace per tenant.
  Rules (origin globs, ids) apply only to unassigned projects and only via the `displayName` the
  client sends; a write without it skips the rule step. Two matching writable namespaces → 409
  `PROJECT_UNASSIGNED` with `writableNamespaces`; anything the caller cannot see → `404
PROJECT_NOT_FOUND`, byte-identical to an unknown id (no existence leak, no 403).
- **uid idempotency** — every create carries a client UUIDv7 `uid`; the server dedupes on it, so
  any write may be retried with the identical body. A `WRITE_TIMEOUT` (503) on the write-through
  call is not retried there (measured, Phase 8 E2E): the write goes to the outbox and the drain or
  `knowledge flush` replays the same uid; a commit that already happened answers 200.
- **Principal** — `{tenantId, subject, scopes, namespaces, projects?}`. Static tokens authenticate
  as `token:<subject>`; OIDC subjects may not start with `token:`. Authors on rows are subjects.
- **RLS** — every request runs as the app role (`NOSUPERUSER NOBYPASSRLS`, not the owner); `serve`
  refuses any other. Tenant and subject are set per transaction (`withScope`, `set_config(…,
true)`).
- **Write path** — prepare (path normalization, signature) → `withScope` insert/dedupe (D11: team
  rows merge across authors into `authors[]`; private rows only with the same author) → embed job
  → commit LSN in `x-sentinal-lsn`.

## ⛔ The `Bun.SQL` rule (HA.md)

**No plain pooled queries on request or queue paths.** Every statement there runs in `sql.begin`
or `withScope` (a connection of its own). A plain pooled `` sql`…` `` occasionally never resolved
under main-thread stalls (Bun 1.3.10), which hung writes and SIGTERM. Startup checks, migrations
and the readiness `SELECT 1` are the only plain queries left. `Bun.SQL` has no `LISTEN`: embed
replicas poll (`EMBED_POLL_MS`).

## Search SQL (`storage/pg/search-sql.ts`, `search-prune.ts`)

- **Results are the contract.** Any speed change must keep `search-rescore.pg.test.ts` (frozen
  reference statement, 220 queries) and `search-prune.pg.test.ts` (pruned against unpruned)
  green. Compare sorted `id:score` lists: the statement's outer `SELECT` is unordered
  (`searchCandidates` sorts in JS).
- **N / avgdl come from `projects.tsv_rows` / `tsv_len_sum`** (V3 triggers), over all of the
  project's rows. A new write path needs nothing: `storage.pg.test.ts` checks the stats against
  a recount after every contract (`testing/pg-stats.ts`).
- **Pruning** (`PRUNE_MIN_ROWS`, default 30k; `forcePrune` for tests): df is always exact and
  counted in ONE pass (`dfSql`). A correlated per-term count re-read the project per term and
  made pruning 2× slower than no pruning.
- **Two transactions per search** (`search-run.ts`): the vector and keyword halves run in
  parallel on two connections (`Promise.allSettled`, each reads only its `projects` column).
  `search-sql.ts` only builds statements. `halfBarrier` (tests only) proves the concurrency.
- **HNSW vector half: filters inside the ordered `LIMIT`** (`FILTER_O` joined in the inner
  subquery), so `hnsw.iterative_scan = relaxed_order` keeps scanning until `limit × 4` chunks
  pass. Filtering after the `LIMIT` returned short lists, even none. A type/author search still
  short (`hnsw.max_scan_tuples`) re-runs the vector half exact (`vectorHalf`,
  `vectorFallback: true`). Index tests need `enable_sort = off` and noisy 384-dim vectors.
- `work_mem` per search transaction only (`SEARCH_WORK_MEM_MB`, `set_config(…, true)`).
- Bench: `src/knowledge/server/bench/search-explain.bench.ts` against a `tests/load/seed.ts`
  database.

## Client gotchas

- **Usage vs reads.** Search hits are marked used through `POST …/usage` (`recordRemoteUse`,
  background, ≤ 100 ids) → storage `markUsed`, the only path to D11 auto-promotion (guard test).
  `GET …/observations?ids=` (`memory_get`) is a pure read.
- **Login endpoints (D8).** Tokens go only to `endpointAllowed` endpoints (`login-config.ts`):
  https on the issuer's host or an exact `oidc.endpointHosts` entry (user config only). Discovery
  (login, logout) and refresh share it; refresh re-checks the saved token endpoint against the
  current config (invalid block / changed issuer / removed host → refused, nothing sent).
- **Client secret + id_token bearer.** `oidc.clientSecretEnv` / `clientSecretFile` resolve to a
  `Secret` (`login-config.ts`; prints `[redacted]` everywhere, only `reveal()` gives the value),
  sent via `clientAuth` to the token and revocation endpoints, never the device endpoint, never
  stored. The sidecar may lack the shell's variable → `oidcFor` error → refresh refused.
  `oidc.bearer: "id_token"` stores the id_token as `accessToken` (`expiresAt` = `exp`,
  `LoginStore.bearer`); refresh refuses a changed bearer and an id_token with another
  `issuer|sub|tenant`. Server: `OIDC_ISSUER_ALIASES` (JWT path only). Google setup:
  `docs/knowledge-server-operations.md#google-oidc` — untested against Google.
- **Namespace prompts.** `knowledge assign` offers `GET /v1/namespaces?access=write&project=`
  (`namespacesWith` in `auth/authorize.ts`, the same filter as the 409); free entry stays allowed.
- **Handles.** Routed rows are shown with ids ≥ 2⁴⁰ (`src/knowledge/client/handles.ts`); every
  memory tool and `knowledge promote` accepts them. Never assume a small local id.
- **Outbox + bindings (V18).** Each queued write records the url, principal scope and project it
  was queued for (`knowledge_outbox_binding`). The drain re-checks it: another url, token subject
  or login identity (subject/tenant) → `knowledge_dead_letter`, never sent, never auto-requeued.
  `knowledge dead-letters` prints ids/counts only, never content. An OIDC refresh of the same
  identity keeps draining. `SENTINAL_KNOWLEDGE_OUTBOX_DIR` moves the outbox to `<dir>/outbox.db`.
- **Flush points.** Background drain; session end ≤ 3 s (`SESSION_END_FLUSH_MS`); shutdown ≤ 5 s
  (`SHUTDOWN_FLUSH_MS`); `sentinal knowledge flush` (exit 1 while anything remains).
- **Hooks fall back to a local `MemoryStore`** when the sidecar is not running — such writes are
  local only. Anything that drives hooks (tests, scripts) must start the sidecar first.
- **The client never loads the embedding model** for a routed project: the server embeds. Thin
  mode (`SENTINAL_KNOWLEDGE_MODE=remote`) does not even start local vectors at boot.
- **Resolution (D10)** — cache → `/v1/locate` (discovery wins over `match`) → only covering /
  only server → unresolved (local + one `knowledge-unresolved` notification per process). The
  resolver memoizes per process; an MCP server and the sidecar are two processes.
- **Interactive resolution suppresses notices** (`notifyOnce` with `interactive`), so the CLI
  cannot learn a D10 config error from the resolver. `openKnowledge` reads the project file itself
  (`readProjectSelection` → `KnowledgeCtx.projectConfigError`); `describeResolution` names it and
  `knowledge servers` exits 1 (only when a server is configured).
- **Server config is read at start.** Changing `SENTINAL_KNOWLEDGE_*` needs a sidecar restart; the
  server reloads `tokens.json` every second.

## E2E (opt-in) — `bun run e2e:knowledge`

`tests/e2e/knowledge*.e2e.ts` + harness `tests/e2e/knowledge/` (self-tests:
`harness.spec-e2e.ts`, no Docker). Details and the gotchas in `sentinal-testing.md`.

| Helper      | Provides                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate.ts`   | `knowledgeE2eSkip()` (env, Docker, image, model), env scrub + loopback/temp-root guard, ports                                                         |
| `pg.ts`     | `startPhase8Postgres()` — one `phase8-` pgvector container per file, owner/app roles, per-db                                                          |
| `server.ts` | `createKnowledgeServer()` — `bun src/cli/index.ts knowledge-server …` from source; start/stop/restart on one port; tokens/admin CLI; superuser counts |
| `job.ts`    | `createJob()` — sandbox + git clone of an origin; `tool()` (MCP, cwd = clone), `hook()`, `cli()`, `kill9()`                                           |
| `mcp.ts`    | `JobMcp` — MCP over stdio with the job's env **and cwd**                                                                                              |
| `proxy.ts`  | fault proxy: `down`, `timeoutNextWrite` (commit, answer 503), `holdWrites`                                                                            |
| `idp.ts`    | device-flow + JWKS test IdP (`setIdentity`, `setAccessTtl`, `refreshes`)                                                                              |

The server runs from **source** because the compiled binary cannot bare-import
`@huggingface/transformers`; the artifact under test is the client binary `dist/sentinal`.
