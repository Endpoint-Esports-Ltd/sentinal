# Distributed Knowledge Server Master Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 5
Worktree: No
Type: Master

## Goal

Give Sentinal an optional, centralized, highly available **knowledge server** that holds memory
(observations + vectors, shared memory, spec history, notifications) for many projects. Ephemeral
agents (Multica-style jobs with a fresh `HOME`/`SENTINAL_HOME` per task) then keep their knowledge
across jobs and machines. Projects are keyed by a **portable project ID** that any checkout of the
same repo derives identically. Without a configured server, today's local sidecar behaviour is
unchanged.

## Architecture

```mermaid
graph LR
    subgraph Agent job (ephemeral HOME)
        H[CC hooks / OC engine / MCP tools] --> S[Local sidecar]
        S --> RB[RemoteKnowledgeBackend]
        RB --> C[(Local SQLite: read cache + outbox)]
    end
    RB -- HTTPS /v1 + Bearer --> LB[Load balancer / Ingress]
    LB --> K1[knowledge-server replica 1]
    LB --> K2[knowledge-server replica N]
    K1 & K2 --> PG[(PostgreSQL + pgvector, HA)]
    K1 & K2 -- JWKS / introspection --> IDP[OIDC IdP e.g. Zitadel]
```

```mermaid
graph TD
    P1[Phase 1: Portable project ID] --> P5
    P3[Phase 3: Auth & tenancy] --> P2
    P3 --> P4
    P3 --> P5
    P9[Phase 9: Retrieval core + eval harness] --> P2
    P9 --> P10
    P2[Phase 2: Protocol + server core] --> P4
    P2 --> P5
    P10[Phase 10: Local retrieval upgrade] --> P5
    P4[Phase 4: Server specs/notifications/shared + HA] --> P6
    P5[Phase 5: Client remote backend] --> P6
    P4 --> P7[Phase 7: Deployment Docker/Helm]
    P6[Phase 6: Client sync + knowledge CLI] --> P8
    P7 --> P8[Phase 8: E2E + docs]
```

**Layout (new code):**

```
src/project/portable-id.ts        # Phase 1
src/retrieval/                    # Phase 9 — pure-TS retrieval core shared by sidecar AND server (no bun:sqlite, no pg)
tests/eval/                       # Phase 9 — offline retrieval eval harness (+ frozen fixture corpus)
src/knowledge/protocol/           # Phase 2 — zod schemas + types for /v1 (shared by server & client)
src/knowledge/server/             # Phases 2, 4 — Bun.serve app, routes, Postgres storage, embed worker
src/knowledge/auth/               # Phase 3 — principals, static tokens, OIDC JWT/JWKS, introspection
src/knowledge/client/             # Phases 5, 6 — RemoteKnowledgeBackend, outbox, cache, sync
src/cli/commands/knowledge*.ts    # Phases 2, 4 (`knowledge-server`), 6 (`knowledge`)
deploy/                           # Phase 7 — Dockerfile, compose, Helm chart
```

## Context (applies to every phase)

### Decisions (user-approved 2026-12-18)

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Centralized data:** observations + vectors, shared project memory, spec index/history (specs, tasks, events), notifications. **Stays local only:** TDD cycles, worktrees/slots, session liveness, settings, runtime pidfiles.                                                                                                                                                                                  |
| D2  | **Client mode = remote-primary + local cache + outbox.** Writes go to the server; if it is unreachable they queue in the local SQLite outbox and drain on reconnect, session end, sidecar shutdown and `sentinal knowledge flush`. Remote reads are cached locally for offline fallback.                                                                                                                         |
| D3  | **Storage = PostgreSQL + pgvector.** Server replicas are stateless; HA is delegated to Postgres (managed, Patroni, CloudNativePG). It must run on-prem via Docker/compose and Kubernetes (Helm).                                                                                                                                                                                                                  |
| D4  | **Embeddings:** the server and the local sidecar use the **same model**, configuration and dtype, from one shared embedder in `src/retrieval/` (`@huggingface/transformers` v3; replaces `@xenova/transformers` v2 and `all-MiniLM-L6-v2`). The default is **`Xenova/gte-small` q8** (384 dims), chosen by the 2026-12-18 spike on 1,876 real observations (results in Phase 9). EmbeddingGemma-300m is an optional later server upgrade. Every vector row stores `model_id`, `dim` and `dtype`, so swapping models later is a background re-embed with dual reads until coverage is complete, never a schema change. With a remote configured, the client **never loads the model**. With no remote, the local sidecar embeds. Documents and queries always use the same dtype. The server advertises its model in `/v1/meta`. |
| D5  | **Auth:** local mode accepts `none` only on loopback/Unix socket, else static API tokens (file/env, hashed). Remote mode validates OIDC bearer tokens: **JWT via JWKS** and **opaque tokens (e.g. Zitadel PATs) via RFC 7662 introspection**, cached. Tenant comes from a configurable claim (Zitadel: `urn:zitadel:iam:user:resourceowner:id`). Scopes are `knowledge:read` / `knowledge:write` / `knowledge:admin`; a token may be limited to project IDs. Agents pass `SENTINAL_KNOWLEDGE_TOKEN`/`_TOKEN_FILE`; humans use `sentinal knowledge login` (OAuth device flow). |
| D6  | **Portable project ID** = `pid1_` + hex SHA-256 of `"v1\n" + normalizedOrigin`. Normalization strips scheme, credentials, `user@`, all ports (a port never identifies a repository; approved in Phase 1 review), a trailing `.git` and `/`, maps the scp-like `git@host:path` form to `host/path`, and lowercases host and path. Precedence: `SENTINAL_PROJECT_ID` env > committed `.sentinal/project-id` > `origin` remote > the only remote > root commit (`pid1r_` + sha256 of the root commit; portable across clones, flagged `forkAmbiguous`) > path (`pidl_`, local only, never sent remotely without a warning). **Trust rule:** a committed `.sentinal/project-id` that differs from the origin-derived id is honoured only when the user's own config (`knowledge.json` `trustProjectIdFiles: true`, or the env var) opts in; otherwise it is ignored with a warning, so a cloned repo cannot claim another project's id. Renamed or transferred repos are handled by a server-side **project alias** (old id → canonical id, Phase 4). |
| D7  | **Packaging:** same repo. `sentinal knowledge-server` subcommand of the existing binary, using `Bun.SQL` (built in since Bun 1.2; this repo runs 1.3.10, so no native dependency). **Unverified until Phase 2's spike:** pgvector through `Bun.SQL` (vectors as `::vector` text casts), advisory locks, `SKIP LOCKED`, and PgBouncer transaction mode (prepared statements). Docker image = binary + `@huggingface/transformers` + baked model, with `SENTINAL_HOME`/model paths pointed at the baked locations and the model loaded offline. |
| D8  | **Migration:** `sentinal knowledge push` uploads existing local (never-remote) observations (path keys → portable IDs), idempotent by dedupe signature/uid. For each project it **discovers** the server and namespace (D10) and associates automatically on a single unambiguous match. Otherwise it **asks the user** (interactive), or with `--non-interactive` reports the project as unresolved and skips it (`--map`/`--server`/`--namespace` settle it). |
| D9  | **Namespaces are explicit assignments of portable project IDs** (revised 2026-12-18). Server hierarchy: **tenant** (hard isolation; the IdP org, or `default` for tokens-only setups) → **namespace** (unit of access, e.g. `endpoint`, `hcd`) → **project**. Each `(tenant, projectId)` is **assigned to exactly one namespace** in a `project_assignments` row, which is the sole authority. Data is keyed by `(tenant, projectId)`, so **moving** a project between namespaces (`knowledge:admin`) is a one-row update with no data rewrite. Principals are granted namespaces (`"*"` or a set), optionally narrowed to project ids. **Auto-assignment rules** are optional per-namespace rules for *unassigned* projects only: an explicit project-id list and/or origin patterns (e.g. `github.com/endpoint-esports-ltd/*`). They never override an existing assignment. On the first write of an unassigned project, the server assigns it in this order: (1) exactly one namespace's rule matches; an origin rule counts only if `sha256("v1\n"+displayName) == projectId`, so a writer cannot claim a public origin under a fake label; (2) otherwise, any matching rule pointing at a namespace the writer cannot write to **blocks** the fallback, so a project an admin has reserved by rule can't be squatted; (3) otherwise, the principal can write to exactly one namespace; (4) otherwise, the server returns 409 `PROJECT_UNASSIGNED`, listing only namespaces the caller can write to. **No existence leaks:** a project assigned to a namespace the caller can't read returns the same 404 `PROJECT_NOT_FOUND` as an unknown id, on reads and writes alike, and never names the namespace. |
| D10 | **Client routing + discovery.** The client config (`$SENTINAL_HOME/knowledge.json`, overridable by `SENTINAL_KNOWLEDGE_CONFIG`) lists **servers**: `{ name, url, token \| tokenEnv \| tokenFile \| login: true, match?: { projectIds?, origins? }, defaultNamespace? }`. `SENTINAL_KNOWLEDGE_URL` (+ `_TOKEN`, `_NAMESPACE`) is an implicit server. Resolving a project to `(server, namespace)` goes: (1) a cached association (`$SENTINAL_HOME`, TTL); (2) **discovery** — `POST /v1/locate {projectIds}` on each candidate server (servers whose `match` hits first, then the rest), which returns the namespace for ids the principal can read and the same "unknown" for unknown and forbidden ids (no existence leak; ≤100 ids per call, rate-limited per principal); exactly one hit is associated automatically; (3) the only server whose `match` hits, or the only configured server, using server-side auto-assignment (D9) and then `defaultNamespace`; (4) still ambiguous or unassigned: interactive CLI **asks the user** (which server/namespace), while agents/hooks stay **local-only** for that project and raise one notification. Discovery runs once per job for ephemeral agents (one cheap call per server, memoized). A project-local `.sentinal/knowledge.json` may only name a server, is honoured only if that server's `match` covers the repo, and any `url`/`token*`/`login` key in it is a hard error. |

| #   | Team decisions (user-approved 2026-12-18, from the analysis of the real dataset)                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D11 | **Team use.** A team shares one server: everyone's clone resolves to the same project id, and namespace grants decide access. **Author attribution:** every write stores the principal's `subject` (SSO user or token name) as `author`. Search, get and context show it, with an optional `author` filter. **Visibility** `team` \| `private` per observation; `private` is readable only by its author, enforced in the storage API **and** in RLS. Admins cannot read private content and may only delete it (compliance). **Defaults:** auto-captured `error`/`fix` observations are `private` (69% of the real dataset is auto-capture, mostly per-session noise); explicit `memory_save`, `decision`, `pattern` and `discovery` are `team`. Defaults are configurable per user and per server in `knowledge.json`; agent jobs can be set to all-team, so a job's learnings outlive it. **Promotion** private → team happens explicitly (`memory_share` / `sentinal knowledge promote`) or automatically once the author's own `use_count` passes a configurable threshold (off by default). The existing `shared` flag keeps its meaning (curated, pinned, always considered for session context). **Path normalization before send:** absolute paths inside the repo become repo-relative and the home directory becomes `~`, in content, title and file_paths (48% of real observations contain `/Users/…`). The local DB keeps the originals. Normalization happens before dedupe signing, so teammates' copies dedupe. |

### Cross-phase contracts (fixed here so Wave 1 phases can run in parallel)

- **Project key on the wire:** an opaque string `projectId` (D6 format). The server never parses
  it beyond `^pid(1|1r|l)_[0-9a-f]{64}$` (Phase 2 validation) and keys every data row by
  `(tenant_id, project_id)`. The namespace comes from `project_assignments` (D9), never from
  the data rows. A human label (`displayName` = normalized origin) is stored for display and
  auto-assignment only. It is never an authority.
- **Namespace on the wire:** project-scoped routes are `/v1/projects/{projectId}/…`. The server
  resolves the namespace from the assignment, then authorizes, so a moved project needs no client
  change. Writes to an unassigned project may carry an optional `namespace` hint, which counts as
  a request and is subject to D9. Other endpoints: `POST /v1/locate`,
  `PUT /v1/projects/{id}/assignment` (assign: write on the target namespace; move: admin). Namespace
  names match `^[a-z0-9][a-z0-9-]{0,62}$`. Phase 2 creates the assignment table, a `default`
  namespace, locate, and assign-on-first-write. Phase 4 adds namespace admin, auto-assignment rules
  and moves.
- **Observation ids:** the server assigns a `bigint` `id`. Clients send a client-generated
  **UUIDv7 `uid`** on every write; the server treats `(tenant_id, uid)` as an idempotency key, so
  outbox replays never duplicate. Local cache rows record `remote_id`.
- **Principal (Phase 3 → 2/4):** `authenticate(req: Request): Promise<Principal | AuthFailure>`,
  `Principal = { tenantId: string; subject: string; scopes: Set<"knowledge:read"|"knowledge:write"|"knowledge:admin">; namespaces: "*" | Set<string>; projects: "*" | Set<string> /* projectIds */; grants?: Map<namespace, Set<scope>> /* per-namespace scopes, e.g. write on A + read on B (Phase 3 review) */; via: "none"|"token"|"jwt"|"introspection" }`.
  Callers check access only through `authorize`/`can(principal, action, namespace, projectId)`
  and never read the flat fields. The scope hierarchy is admin > write > read and never overrides
  D11 visibility. Static-token subjects are prefixed `token:`.
  Phase 3 (Wave 1) delivers it. Phase 2 (Wave 2) wires it into every route; the default
  `AUTH=none` (loopback only) yields a local principal (`tenantId: "default"`). Phase 4 adds
  namespace admin and its tests.
- **API:** versioned under `/v1`, JSON, zod-validated (`src/knowledge/protocol/`). `GET /v1/meta`
  returns `{ serverVersion, protocol: 1, embeddingModel, capabilities[] }`. `GET /healthz` (process)
  and `GET /readyz` (DB reachable + migrations applied + model loaded) are unauthenticated.
- **Reuse, don't fork:** sanitize (`src/memory/sanitize.ts`, no imports) and dedupe signature
  (`src/memory/dedupe-signature.ts`, `node:crypto` only) are reused as-is. Everything else the
  server and the sidecar share — composed embedding text, embedder, identifier tokenizer, entity
  extraction, RRF, freshness/decay, MMR, the session-context builder and the token-budget packer —
  lives in `src/retrieval/` (Phase 9). It is pure TypeScript with injected I/O (no `bun:sqlite`, no
  Postgres), and a test enforces that. The server's import graph must not reach `bun:sqlite`
  (Phase 2 test).
- **Retrieval core API (Phase 9 → 2, 10):** `composeEmbeddingText(obs)`,
  `Embedder { id, dim, dtype, embedQueries(texts), embedDocuments(texts): Float32Array[][] /* chunk vectors per doc, max 4 */ }`.
  The embedder embeds one text per call: q8 output varies with batch size, and single-text
  calls are as fast as batches, so sidecar and server vectors are byte-identical.
  `applyFreshness` is multiplicative, on the RRF scale.
  `buildSessionContext(lists, budget | options)` and `normalizePaths(text, {repoRoots[], home})`.
  **Loading recipe (Phase 9 spike):** `@huggingface/transformers` 3.8.1 (pinned) loads inside a
  `bun --compile` binary only as a self-contained `Bun.build` bundle with `sharp` stubbed as a
  throwing function, with its native runtime provisioned in `deps/hf3` (separate from v2's
  `deps/bin`). Phase 2's server, Phase 7's image and Phase 10's sidecar all reuse this recipe.
  Loading the embedder Worker by file URL inside a compiled binary is unverified; Phase 2 checks
  it.
  `identifierTokens(text)`, `extractEntities(obs)` (file paths, directories/modules, symbols,
  packages), `rrf(lists, {k: 60})`, `applyFreshness(score, obs, now)` (search-time decay only),
  `mmr(candidates, {lambda})`, `packToBudget(items, tokens)`,
  `buildSessionContext({ core, recent, hybrid, entityHits }, budget)`, and
  `renderContextIndex(items)`, which renders one line per item with its id so the agent fetches
  full text with `memory_get`, and `normalizePaths(text, {repoRoot, home})` (D11).
- **Tenant isolation:** the storage API requires a `Principal`/`(tenantId, namespace)` on every
  call; there is no unscoped method. It is backed by Postgres **row-level security**:
  - `ENABLE` + `FORCE ROW LEVEL SECURITY` on every tenant table.
  - The app connects as a **non-owner role**. Migrations run as a separate owner role.
  - Policies compare against `current_setting('sentinal.tenant', true)` and **deny when it is
    unset**.
  - Every storage call runs inside `sql.begin(...)` with `SET LOCAL sentinal.tenant`, because
    `SET LOCAL` does nothing outside a transaction.
  - Phase 2's spike proves that an unset tenant returns 0 rows and that the owner bypass is closed.
  - Phases 2 and 4 add negative tests for cross-tenant and cross-namespace access, existence leaks
    (404 parity), squatting, and the locate cap.
- **Write path:** clients send writes **immediately** (write-through) and queue to the outbox only
  on failure. The outbox directory defaults to `SENTINAL_HOME` but can be put on a persistent
  volume (`SENTINAL_KNOWLEDGE_OUTBOX_DIR`). `sentinal knowledge flush` runs the direct-store sweep,
  then drains, and **exits non-zero, printing the count of unsent items**, so job teardown can fail
  loudly.
- **Server HA rules:** no per-replica state that affects correctness. Migrations run under a
  Postgres advisory lock. Embedding work is a Postgres job table claimed with
  `FOR UPDATE SKIP LOCKED`, so any replica processes it. Search falls back to Postgres full-text
  search (`tsvector`) for rows whose vectors are still pending.
- **Client configuration:** the D10 server list, plus `SENTINAL_KNOWLEDGE_URL`. With neither
  configured, local mode applies with no behaviour change. `SENTINAL_KNOWLEDGE_NAMESPACE` is the
  implicit server's `defaultNamespace`. Other client variables:
  `SENTINAL_KNOWLEDGE_TOKEN` / `SENTINAL_KNOWLEDGE_TOKEN_FILE`, `SENTINAL_KNOWLEDGE_MODE`
  (`auto` | `remote` | `local`). Server configuration uses the `SENTINAL_KNOWLEDGE_SERVER_*` prefix
  (`DATABASE_URL`, `BIND`, `AUTH` = comma list of `none`/`tokens`/`oidc`, `TOKENS_FILE`,
  `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_TENANT_CLAIM`, `OIDC_INTROSPECTION_CLIENT_ID`/`_SECRET`).
- **Tests:** units use a storage fake. Postgres integration tests are opt-in via
  `SENTINAL_TEST_PG_URL` and skip with a reason otherwise. Phase 2 adds a pgvector service
  container to CI. No test touches the real `~/.sentinal`.

### Retrieval & performance design (research 2026-12-18)

These come from two research passes: how current agent-memory systems store and search memory
(Mem0 v2/v3, Zep/Graphiti, Letta, GitHub Copilot Memory, Anthropic contextual retrieval) and how
to serve search fast. The eval harness must confirm each choice before it becomes the default.

**Data model (local and server):**

- **One composed vector per observation:** `type | title | tags | files` followed by the content.
  This replaces today's one vector per field and per tag. An optional title vector is kept only if
  the eval harness shows it helps.
- **Vectors in a side table** keyed `(observation, model_id)`, storing `dim` and `dtype`. Server
  vectors are `halfvec`. Content longer than the model's context is chunked; short content is not.
- **Identifier-aware full text:** a generated `tsvector` that adds `camelCase`, `snake_case` and
  path-segment splits, plus a `simple` (unstemmed) copy. The local equivalent is FTS5.
- **Entity table** `observation_entities` (files, directories/modules, symbols, packages), filled
  by deterministic extraction. It boosts results that match the files the session is changing. No
  graph DB (rationale under Out of Scope).
- **Validity and citations:**
  - `valid_from`, `invalidated_at`, `superseded_by`. These are set by an explicit `memory_update`,
    or by a deterministic rule: same type, same file and a near-duplicate title supersedes the
    older entry. Observations are add-only; nothing is deleted by inference.
  - `citations[] {path, lines?, commit?, contentHash}`. The client re-checks the hash at restore
    time and demotes or labels stale citations. Only the client can see the repo.
  - `last_used_at` / `use_count`: an expiry timer that resets on use, as GitHub Copilot does.
  - Decay is applied at **search time only**. Data is never deleted by decay.

**Ranking:**

- **Hybrid search fused with RRF (k=60):** 50 vector + 50 full-text candidates, followed by
  freshness/quality/entity boosts. Full text uses **OR** queries over the identifier-split
  column. The spike found that today's AND-of-quoted-terms FTS query returns nothing for 70–74% of
  natural-language queries (nDCG .044 on paraphrases), so today's "hybrid" search is effectively
  vector-only. Phase 10 fixes this locally.
- **Spike result (2026-12-18, nDCG@10 on 216 queries):** gte-small q8 with a composed vector and
  RRF scores .875, against .738 for today's search (+.137, CI [.09, .18]). BM25 with the
  identifier split alone scores .882. Keywords carry identifiers and errors; vectors carry
  paraphrases (D set: .806 vector vs .436 keyword). MMR did not improve search relevance, so it is
  used only for session-context diversity, and only if the harness shows a gain.
- **Session-start context:** pinned/high-quality "core" items + the N most recent + hybrid hits on
  a git-derived query (branch, active plan and task, changed files, last prompt) + entity matches.
  These are fused, then optionally diversified with MMR (λ≈0.7, behind a `diversify` flag that is
  on only if the eval harness's session-start set shows a gain), then packed to a token budget,
  then rendered as an id index.
- **Optional, eval-gated, later:** a CPU cross-encoder reranker for on-demand search only, and LLM
  contradiction or consolidation workers.

**Server performance:**

- **Embedder:**
  - In process, running in a Worker, warmed up before `/readyz` passes.
  - Explicit `intraOpNumThreads` (1–2) per session.
  - q8, which the spike measured at within 0.02 of fp32 quality: query p50 2.3 ms, about 140 MB RSS.
  - A per-replica LRU cache of query embeddings, keyed by model, dtype and normalized text.
- **Hybrid search is one SQL statement:** a CTE with a vector top-K, an FTS top-K and RRF, one
  round trip, returning trimmed index fields with full text fetched lazily.
- **Size-routed vector path:**
  - Projects under about 30k rows use an exact scan on a `(tenant, project)` B-tree, which is
    exact and fastest at this size.
  - Larger projects use HNSW (`halfvec`, m=16, ef_construction=64) with
    `hnsw.iterative_scan = relaxed_order` and `ef_search` of 100–200.
  - Routing uses a per-project row count stored on the project.
- **Indexes and pooling:**
  - A covering index `(tenant, project, created_at DESC) INCLUDE (id, type, title)` for "recent N".
  - Per-table autovacuum tuning.
  - The `Bun.SQL` pool with prepared statements; no PgBouncer at first.
- **Per-project `generation` counter**, bumped in the write transaction:
  - The session-context ETag is `W/"gen-<n>-<sha256(request inputs: query, branch, changed files, budget, cfg)>-<UTC day>"`. Different inputs never get a 304, and the day bucket bounds decay drift. Usage counters (`last_used_at`, `use_count`) do **not** bump the generation.
  - A result cache keyed by generation, so it is never stale.
- **`/v1/session-context` composite endpoint:** all session-start searches run server-side in one
  request. `/v1/search/batch` accepts up to 8 queries. Responses are gzip-compressed above 1 KB.
- **Write path:**
  - Synchronous insert, so full text finds the row immediately; the response is 201 with the
    commit LSN.
  - Embedding runs through the async job queue: `SKIP LOCKED` batches of 32, woken by
    `LISTEN/NOTIFY`, with polling as the fallback.
  - Vector search skips rows without a vector yet; the full-text half covers them.

**Client performance:**

- Prefetch session context at sidecar boot.
- Session context uses stale-while-revalidate from the SQLite cache, revalidated with the ETag.
- On-demand search goes to the network first with a 300 ms timeout, then falls back to the cache.
- One keep-alive connection per server.
- Pending outbox writes are merged into results (read-your-writes).

**SLOs (server-side, at expected concurrency):**

| Operation                                                     | Target                  |
| ------------------------------------------------------------- | ----------------------- |
| Query embedding (warm, cache miss)                            | p95 ≤ 15 ms             |
| Search, project ≤ 10k rows                                    | p50 ≤ 30 ms (1k rows), ≤ 40 ms (10k rows, since 2026-12-21); p95 ≤ 80 ms |
| Search, 100k-row project                                      | p95 ≤ 150 ms            |
| Session context                                               | p95 ≤ 200 ms            |
| Session context, 304 (unchanged)                              | p95 ≤ 20 ms             |
| Write ack                                                     | p95 ≤ 50 ms             |
| Embedding lag                                                 | p95 ≤ 2 s               |
| Recall canary (vs exact scan)                                 | recall@10 ≥ 0.95        |
| Sidecar-observed search, same region                          | p95 ≤ 250 ms            |

Phase 4 measures these with per-stage histograms, a recall canary and a k6 suite at 1k/10k/100k
rows per project. Read replicas with LSN read-your-writes, a materialized core-context row,
micro-batching, and a shared embedding cache are later options, added only when a metric demands
them.

### Constraints

- Sentinal's 400/600-line limits and TDD guard apply. `src/sidecar/client.ts` (399 lines) and
  `store-observations.ts` (400) are at the limit, so new code goes in new modules.
- Dual target: client-side behaviour lives in the sidecar/`src/`, so Claude Code, OpenCode 1 and
  OpenCode 2 inherit it with no adapter change (verify in Phase 8).
- ~40 direct `new MemoryStore()` fallbacks bypass the sidecar. They keep writing locally; the
  outbox (Phase 5) is filled from the local DB, so those writes still reach the server later.
  `memory_maintain` opens the store directly; in remote mode decay/prune become server-side
  (`knowledge:admin`).
- Never log tokens. Redact `Authorization` everywhere. Client-side sanitization still runs before
  send; the server re-sanitizes.
- **Ephemeral-job risk:** a job that ends with a non-empty outbox loses those writes. Mitigations:
  a synchronous flush in session-end, a bounded flush on sidecar shutdown, the
  `sentinal knowledge flush` command for job teardown, and a `doctor` warning.

## Waves

**Wave 1 — Foundations (parallel):** portable identity (1), the auth library (3), and the
retrieval core with the eval harness and model spike (9). They touch disjoint directories and
meet only through the contracts above.
**Wave 2 — Cores (parallel):** the server core (2) on Postgres, and the local retrieval upgrade
(10) on SQLite. Both are built on the retrieval core and share no file.
**Wave 3 — Integration (parallel):** the server gains its remaining resources and real auth (4),
while the client backend is built (5). They share only `src/knowledge/protocol`, where each may
add **new files only**, prefixed `server-*` (Phase 4) or `client-*` (Phase 5). Neither edits
`index.ts`.
**Wave 4 — Productization (parallel):** client sync and the `sentinal knowledge` CLI (6) vs
deployment and CI (7). Phases 2 and 4 already finish the server CLI, so Phase 7 only consumes it.
**Wave 5 — Proof:** an end-to-end ephemeral-agent scenario across all three targets, plus docs.

### File ownership (same-wave phases never share a file)

| Phase | Owns (create/modify)                                                                                                                                                                                        |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `src/project/portable-id*.ts`, `src/project/origin-glob*.ts`, `src/cli/commands/project-id*.ts`, `src/cli/index.ts`, `src/memory/shared.ts` (gitignore allowlist), `.sentinal/.gitignore`                   |
| 2     | `src/knowledge/protocol/**`, `src/knowledge/server/**`, `src/cli/commands/knowledge-server*.ts` (`serve`, `migrate`), `src/cli/index.ts`, `.github/workflows/release.yml` (pgvector service). **Not** `src/memory/**` |
| 3     | `src/knowledge/auth/**` only. JWT verification uses WebCrypto (`crypto.subtle`), so no new dependency: Phase 9 owns `package.json` in Wave 1 |
| 9     | `src/retrieval/**`, `tests/eval/**`, `package.json`/`bun.lock` (**adds** `@huggingface/transformers` v3 next to `@xenova/transformers`), build externals in `package.json` scripts, `scripts/release-build.mjs`/`scripts/pre-release.mjs`, the runtime loader `src/memory/native-deps.ts` + `src/memory/setup*.ts` (+ tests), `src/cli/target-assets.test.ts` (bundle guard) |
| 10    | `src/memory/**` **except** the Phase 9 files above (search, vector store, embeddings, migrations V16, restore, memory CLI `src/memory/cli*.ts`), `src/sidecar/memory-routes.ts`                         |
| 4     | `src/knowledge/server/**`, new files in `src/knowledge/protocol/`, `src/cli/commands/knowledge-server*.ts` (`tokens`, `namespaces`, `aliases`), `tests/load/**` (k6). **Not** `src/memory`, `src/sidecar` or `src/cli/index.ts`     |
| 5     | `src/knowledge/client/**`, new files in `src/knowledge/protocol/`, `src/sidecar/memory-routes.ts` (+ new sidecar modules), `src/memory/migrations*.ts` (V17), `src/memory/maintain-mcp-tools.ts`, `src/memory/related-search.ts` |
| 6     | `src/knowledge/client/**` (sync), `src/spec/**` hooks into the outbox, `src/hooks/session-notifications.ts`, `src/memory/shared.ts`, `src/cli/commands/knowledge.ts` + `src/cli/commands/knowledge/**` (client CLI; never `knowledge-server*.ts`), `src/cli/commands/project-id*.ts`, `src/cli/index.ts`, `src/cli/commands/doctor*.ts`, `src/memory/write-mcp-tools.ts` + `src/memory/mcp-tools.ts` (visibility/author), shipped prose for those payloads in `targets/**` |
| 7     | `deploy/**`, `.github/workflows/**`, `docs/knowledge-server-operations.md`                                                                                                                                   |
| 8     | `tests/e2e/knowledge*`, `docs/knowledge-server.md` (client guide), `README.md`, `.sentinal/rules/**`                                                                                                           |

## Phases

| Phase | Wave | Title                                   | Objective                                                                                                 | Dependencies |
| ----- | ---- | --------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------ |
| 1     | 1    | Portable project identity               | D6 derivation + trust rule, override file/env, origin globs, mapping from local path keys                 | None         |
| 3     | 1    | Auth & tenancy                          | Principal, static tokens, OIDC JWT/JWKS (WebCrypto), introspection, scopes, namespace grants              | None         |
| 9     | 1    | Retrieval core + eval harness           | Model spike → default model; `src/retrieval/` pure core; offline eval harness with baselines              | None         |
| 2     | 2    | Knowledge protocol + server core        | Bun.SQL/pgvector spike; `/v1`; Postgres storage + RLS; hybrid SQL; embed queue; session-context; `serve` | 3, 9         |
| 10    | 2    | Local retrieval upgrade                 | Sidecar on retrieval core: new model, composed vectors, RRF, entities, validity/citations, new restore    | 9            |
| 4     | 3    | Server: specs, notifications, shared+HA | Spec/notification/shared endpoints; namespaces, aliases, tokens CLI; real auth; caching; SLO/k6; HA       | 2, 3         |
| 5     | 3    | Client remote backend                   | Sidecar remote-primary memory, D10 resolution + discovery, cache + outbox, prefetch/SWR, thin client     | 1, 2, 3, 10  |
| 6     | 4    | Client sync + knowledge CLI             | Sync specs/notifications/shared; `sentinal knowledge login/servers/assign/status/flush/push`; doctor      | 4, 5         |
| 7     | 4    | Deployment (Docker / compose / Helm)    | Image with baked model, compose (server+pgvector), Helm chart (PDB, migration Job), HA docs, CI           | 4            |
| 8     | 5    | E2E ephemeral-agent proof + docs        | Isolated E2E: two fresh homes and paths, same origin → shared memory; outage/outbox; docs + rules         | 6, 7         |

## Progress Tracking

- [x] Phase 1: Portable project identity (Wave 1)
- [x] Phase 3: Auth & tenancy (Wave 1)
- [x] Phase 9: Retrieval core + eval harness (Wave 1)
- [x] Phase 2: Knowledge protocol + server core (Wave 2)
- [x] Phase 10: Local retrieval upgrade (Wave 2)
- [x] Phase 4: Server: specs, notifications, shared memory + HA (Wave 3)
- [x] Phase 5: Client remote backend (Wave 3)
- [x] Phase 6: Client sync + knowledge CLI (Wave 4)
- [x] Phase 7: Deployment (Docker / compose / Helm) (Wave 4)
- [x] Phase 8: E2E ephemeral-agent proof + docs (Wave 5)

**Total Phases:** 10 | **Completed:** 10 | **Remaining:** 0

## Deferred follow-ups

- **Search SLO miss (binding, user decision 2026-12-18: accept and defer).** Phase 4's load suite
  on a shared laptop failed the search SLOs: 1k p50 ≈ 45 ms (target 30), 10k p95 ≈ 133 ms (80),
  100k p95 1.2–3.3 s (150). The targets are **unchanged**. **Mostly done** by
  [the search-pruning plan](2026-12-19-knowledge-search-pruning.md) (corpus statistics on write,
  cheaper rescoring, exact-df MaxScore pruning from 30k rows; results identical, eval unchanged)
  and **measured on dedicated hardware** (2026-12-19, one machine per tier,
  `deploy/compose/load/run-multihost.sh`): 1k p50 21.6 / p95 28.6 ms, 10k p50 54.4 / p95 65.6 ms,
  100k p95 141.6 ms, no failed request. **Still open:** 10k p50 (54 vs 30 ms — matching and
  scoring below the pruning threshold) and query-embedding p95 in the search phase (19.9 vs
  15 ms, two api replicas on one 8-thread node). **In progress** in
  [the 10k-latency plan](2026-12-20-knowledge-search-10k-latency.md): the two search halves run
  in parallel (10k p50 62.8 → 45.9 ms locally, results identical; no keyword-SQL variant
  helped), and `run-multihost.sh` caps the api replicas' embed threads. Dedicated hardware
  (2026-12-20, same machines, same-day baseline): **query-embedding p95 resolved** (20.1 →
  9.4 ms); 10k p50 50.6 → 37.3 ms (p95 44.5). **Resolved 2026-12-21 by a target change (user
  decision):** the 10k p50 target is now 40 ms. Reaching 30 ms needs a scoring change (e.g. a
  smaller pass-2 pool) that changes results, and the extra ~7 ms is invisible to callers: the
  client allows a search 300 ms before it falls back to its cache, and the p95 (44.5 ms) is far
  inside its 80 ms.
- **Write ack and embedding lag during a search+write burst — resolved.** One machine per tier:
  write ack p95 6.7 ms (split) / 11.7 ms (combined), embedding lag p95 236 ms / 47.5 ms (targets
  50 ms / 2 s). The ~28 s split-topology lag measured on one host was CPU contention.
- ~~**Filtered vector candidates (Phase 4 code review).**~~ **Fixed** by
  [the filtered-candidates plan](2026-12-20-knowledge-filtered-vector-candidates.md): the type,
  author and validity filters run inside the HNSW scan's ordered `LIMIT`, so the iterative scan
  fills the list, and an exact scan of the filtered rows takes over when a type/author filter
  still comes up short. Visibility was never affected (RLS on `observation_vectors` filters the
  index scan itself). At 100k rows every filtered query returns `limit` candidates (before: 21 of
  50 at 10% selectivity, about 2 at 1%), p95 ≤ 80 ms.
- **Session recall boundary (Phase 4 eval).** Private session recall: server .884 vs local .916,
  paired CI [−.092, .000]. Accepted at the boundary; revisit with the session-context work.
  **Diagnosed 2026-12-21** ([entity-candidates plan](2026-12-21-knowledge-entity-candidates.md),
  cancelled): the whole gap is 2 of 12 sessions. It is not an unreachable candidate — replayed at
  session time, the missing rows are in the server's lists. About half is the **author label**
  that server context lines carry and the local reference does not (more tokens per line, fewer
  items in the 500-token budget; blanking it moves the mean −.032 → −.018); the rest is the hybrid
  search ordering in one session. Next: compare both paths with the same line format (fair eval).
- ~~**Server usage endpoint (Phase 6 plan approval).**~~ **Done** by
  [the usage + namespaces plan](2026-12-19-knowledge-usage-and-writable-namespaces.md):
  `POST /v1/projects/{id}/usage` (storage `markUsed`) records search hits; `GET …/observations?ids=`
  is a pure read and no longer counts as a use.
- ~~**Writable-namespace listing (Phase 6 plan approval).**~~ **Done** by the same plan:
  `GET /v1/namespaces?access=&project=` (filtered like the D9 409); `knowledge assign` (and `push`
  through it) offers that list; `sentinal knowledge namespaces` prints it.
- ~~**CLI ignores the D10 hard error for project-local server keys (Phase 8 E2E).**~~ **Fixed**
  by the coordinator before master verification: `openKnowledge` records
  `readProjectSelection(...).error` as `projectConfigError`, `describeResolution` names it, and
  `knowledge servers` exits 1. The E2E case is a normal `it()` again.
- ~~**OpenCode 2 TDD guard and relative write paths (possible, Phase 8 E2E).**~~ **Resolved**:
  the worker ran a pre-v1.50.1 plugin; `0aaeb2f` (v1.50.1) resolves a relative `path` against
  the location before the guard. Verified live on v1.52.0 (2026-12-20): a relative edit is
  allowed.
- ~~**OIDC discovery allow-list (Phase 6 code review).**~~ **Done** by
  [the OIDC allow-list plan](2026-12-19-knowledge-oidc-discovery-allowlist.md): `oidc.endpointHosts`
  (exact hosts, user config only); login, logout and refresh share `endpointAllowed`, and refresh
  re-checks the saved token endpoint against the current config.
- ~~**Device grant with a client secret (OIDC allow-list plan).**~~ **Done** by
  [the Google login plan](2026-12-20-knowledge-login-google.md): `oidc.clientSecretEnv` /
  `clientSecretFile` (never inline, never stored with the tokens), `oidc.bearer: "id_token"` for
  providers with opaque access tokens, `verification_url` accepted, and the server's
  `OIDC_ISSUER_ALIASES`. Not tested against Google itself.

## Out of Scope

- Syncing TDD cycles, worktrees or session liveness (D1).
- Cross-tenant sharing, a web UI for the server (the existing dashboard stays local), and
  multi-region active-active writes (HA = Postgres failover + stateless replicas).
- Optional extras in Phase 7 (HPA, ServiceMonitor, a bundled TLS proxy) may be deferred to a follow-up.
- **Knowledge-graph database (Neo4j, FalkorDB, Graphiti-style).** Our relationships (memory→file,
  module or symbol; memory→the memory it supersedes; error→fix) are one hop, so the entity table
  plus foreign keys covers them. A graph store would be a second stateful HA system, and building
  it needs an LLM on every write. Mem0 dropped its graph store for an entity table in 2026. If
  multi-hop questions ever matter, recursive CTEs or Apache AGE inside the same Postgres can
  answer them.
- **Binary quantization:** recall is poor at 384 dims without re-ranking 100+ candidates, and
  `halfvec` already halves storage.
- **pgvectorscale / VectorChord:** they pay off only beyond about 2–10M vectors, and managed
  Postgres services often lack them. Plain pgvector can be swapped later without an API change.
- **Late chunking / multi-vector (ColBERT):** observations are about one chunk each (average ~970
  characters), so there is no measured gain, at several times the storage and query cost.
- A separate embedding service (TEI/Infinity) for queries, which adds a network hop. It is a later
  option for GPU bulk re-embeds only.
