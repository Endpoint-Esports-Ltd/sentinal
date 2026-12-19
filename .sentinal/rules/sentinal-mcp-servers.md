# Sentinal MCP Server (Self-Hosted)

The only MCP server this repo configures at the project level is **`sentinal`** itself (see `targets/claude-code/.mcp.json` and `targets/opencode/opencode.json`). It's a single server exposing **49 tools across 8 domains**, all registered by `createSentinalServer()` in `src/mcp/server.ts:36`.

> ⚠️ This count was previously stated as "28 tools across 6 domains" and was already wrong before the runtime domain existed — the real pre-Phase-3 figure was **31 across 6** (the Memory table below was missing `memory_update`, `memory_delete` and `memory_share`). `src/mcp/server.test.ts` now asserts registration, so a domain that is never wired in is caught; the COUNT is still hand-maintained.

> **Note:** Sentinal _also_ ships global MCP server configurations for `context7`, `web-search`, `grep-mcp`, and `web-fetch` — those are installed once into the user's Claude Code / OpenCode config by the installer and are NOT documented here.

## Invocation

```jsonc
// targets/claude-code/.mcp.json
{
  "mcpServers": {
    "sentinal": {
      "command": "sentinal",
      "args": ["mcp-server"],
    },
  },
}
```

Equivalent to running `sentinal mcp-server` or `bun run mcp` locally.

## Tool Catalog

### Memory Domain (`src/memory/mcp-tools.ts`) — 9 tools

| Tool              | Purpose                                                     |
| ----------------- | ----------------------------------------------------------- |
| `memory_search`   | Semantic + keyword search; `scope` project / related / all  |
| `memory_timeline` | Chronological context around an anchor observation          |
| `memory_get`      | Fetch full observation details by ID                        |
| `memory_save`     | Save a decision/discovery/error/fix/pattern observation     |
| `memory_update`   | Correct/supersede an observation in place, refreshing it    |
| `memory_delete`   | Delete an observation (destructive, unrecoverable)          |
| `memory_share`    | Promote observations to `.sentinal/project-memory.json`     |
| `memory_maintain` | Maintenance ops (prune, reindex)                            |
| `memory_stats`    | Database statistics (observation counts, project breakdown) |

`memory_search` `scope` (cross-project scope, Phase 2): `project` (default with `project`) and
`all` (default without) are the old behaviour. `related` = base (`project ?? cwd`) identity plus
every existing `.sentinal/related.json` entry (`loadRelatedProjects(resolveWorkspaceRoot(base))`),
one search per identity through the EXISTING `client.memorySearch` / `service.search` — no sidecar
route, so it works with old sidecars — merged round-robin (`src/memory/related-search.ts`; scores
are not comparable across searches), deduped by id, truncated to `limit`, with a `Project` column.

**Remote behaviour (knowledge server — `sentinal-knowledge-server.md`).** For a project routed to a
knowledge server the memory tools are answered through the sidecar's knowledge client; the tool
surface and the count (49) are unchanged:

- `memory_save` takes `visibility` (`private` | `team`; defaults: auto-captured `error`/`fix`
  private, everything else team — `knowledge.json` `visibility`). The reply's id is a **handle**
  (≥ 2⁴⁰), accepted by `memory_get`/`memory_update`/`memory_delete`/`memory_timeline` and
  `sentinal knowledge promote`.
- `memory_search` results from the server carry an `Author` column (`token:<subject>` or the OIDC
  subject) and take an `author` filter; local rows have no author (the tool says so).
- `memory_maintain` also runs the action on the server for every routed project
  (`remoteMaintain`, `POST …/admin/maintain`, one line per project; needs an admin scope).
- `memory_share` (`.sentinal/project-memory.json`) is unrelated to server `team` visibility.

### Spec Workflow Domain (`src/spec/mcp-tools.ts`) — 10 tools

| Tool                | Purpose                                                     |
| ------------------- | ----------------------------------------------------------- |
| `spec_init`         | Get all workflow context in one call                        |
| `spec_status`       | Current active plan, progress, remaining tasks              |
| `spec_register`     | Register/update a plan in the SQLite index                  |
| `spec_plan_parse`   | Parse a plan .md file into structured metadata              |
| `spec_config`       | Read `SENTINAL_*` env config snapshot                       |
| `spec_events`       | Recent lifecycle events for a spec                          |
| `spec_metrics`      | Per-task timing + plan duration (scoped by `project`)       |
| `spec_notify`       | Create a notification (optional `project`, default cwd)     |
| `spec_wait_file`    | Block until a reviewer-output file appears                  |
| `spec_master_audit` | Reconcile a master plan against its child plans (read-only) |

⛔ `spec_master_audit` is **direct-fs and takes no deps**, unlike every other tool in
this domain. It resolves a master's children by their `Parent:` back-link — never by
globbing `<master-slug>-phase-*.md`, which false-positives on spike files and misses
off-convention children. Only `VERIFIED` passes: `COMPLETE` means _implemented,
awaiting verification_, so a fail-list naming only `PENDING`/`IN_PROGRESS`/`DRAFT`
would let the very drift this tool exists to catch through. Do **not** give it a
sidecar route or a `store` dependency — `store` is `null` in production whenever the
sidecar runs, which would make it pass every test and do nothing in the field.

It also returns non-blocking **`warnings`** (`no-review-evidence`) for each VERIFIED child with no
`<slug>.spec-review.json` beside it — the worker probably skipped `/spec`'s code review (seen in the
2026-10-02 live master run, where workers marked one-line doc plans VERIFIED in under 30 s).
Warnings never change `ok`: older children predate review files, and none are raised when
`SENTINAL_SPEC_REVIEWER_ENABLED=false`. In Orca Mode the coordinator checks the same file before
merging and treats a missing one as a failed phase (`spec-master-execute` step 5).

**Foreign (cross-repo) children** (`src/spec/master-audit-foreign.ts`, Phase 3 of
`docs/plans/2026-11-05-cross-project-scope.md`): a child with `Repo:` is a **seed**. Its status is
read from its `Location:` (absolute, or relative to the resolved `Repo:` — absolute, a
`related.json` name via `loadRelatedProjects(<master workspace>, {identity: p => p})`, else relative
to the master's repo root, found by walking up to a `.git` entry — no git spawn). Findings:
`foreign-location-missing` (VERIFIED seed without `Location:`, or an unreadable one),
`foreign-link-mismatch` (the copy's `Parent:` is not this master; `Master:` is never checked),
`foreign-status-disagrees` (seed ≠ copy). A seed without `Location:` that is not VERIFIED uses its
own status; a CANCELLED seed is excluded without reading the copy. `ChildPlan` gains `repo` and
`location`; `no-review-evidence` looks beside the **Location** file; the rendered table gains a
`Repo` column only when some child is foreign. Another repo's `docs/plans` is never scanned.
`spec_plan_parse` prints `Parent`/`Repo`/`Base`/`Master`/`Location` when present (parsed by
`parser-header.ts`, raw strings; `Spec.repo/base/master/location` are omitted when absent).

`spec_notify` takes an optional `project` (default: the MCP server's cwd), resolved with
`resolveProjectIdentity` and sent as `projectPath` with `source: "spec-notify"` (D5), so the notice
reaches that project's session-start digest. `spec_metrics` passes its `project` to
`client.getSpecMetrics(id, project)` → `GET /spec/metrics?spec_id=&project=`, which disambiguates a
plan slug that several projects share (D6 — `specs.id` is `<project>::<slug>`; tools accept either
the slug or the stored key).

### TDD Domain (`src/tdd/mcp-tools.ts`) — 3 tools

| Tool            | Purpose                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------- |
| `tdd_status`    | Read TDD cycle state (per file, or all active **in the current project** — optional `project`) |
| `tdd_set_state` | Transition state: IDLE/TEST_WRITTEN/RED/GREEN                                                  |
| `tdd_clear`     | Clear state for a file or entire spec                                                          |

⛔ **`tdd_status`'s list mode is project-scoped, and fails OPEN (D6 of
`docs/plans/2026-09-23-signals-that-reach-nobody.md`).** `project` is optional and
defaults to `process.cwd()`; it is normalized with `resolveProjectIdentity`, so a
worktree or subdirectory lists its main checkout's cycles. It is scoped on **both**
paths: the store path filters in SQL (`listActiveTddStates(specId, projectPath)`,
which excludes NULL-project rows), while the sidecar path — the one production
actually takes, since `store` is `null` whenever the sidecar runs — now sends the
project too (`client.listActiveTddStates(specId, identity)` →
`GET /tdd-state/list?project=`, which also resolves a shared spec slug to this
project's key) **and still** filters the fetched rows client-side with
`scopeCyclesToProject` (`src/opencode/native-tdd-status.ts`), because a pre-hardening
sidecar ignores the param. That helper drops `projectPath: null` like the store does, but **keeps** a row whose
`projectPath` key is absent entirely (a pre-V13 sidecar cannot say), so an old
sidecar over-reports rather than going silently empty. The OpenCode native
`sentinal_tdd_status` tool scopes the same way from `context.directory`. Do not
make `project` required — that is the write-side rule (`bulkTddTransition`), not this one.

### Worktree Domain (`src/worktree/mcp-tools.ts` + `adopt-mcp-tool.ts`) — 7 tools

| Tool               | Purpose                                          |
| ------------------ | ------------------------------------------------ |
| `worktree_detect`  | Find worktree for a plan slug                    |
| `worktree_create`  | Create a git worktree for a plan (runs `setup`)  |
| `worktree_ensure`  | Create-or-**adopt** a worktree (another tool's)  |
| `worktree_diff`    | Summarize file changes, insertions, deletions    |
| `worktree_sync`    | Squash-merge worktree back to base (destructive) |
| `worktree_abandon` | Remove (Sentinal-owned) or release (external)    |
| `worktree_cleanup` | Clean up all stale worktrees missing from disk   |

⛔ **A transport failure on a destructive route is NOT evidence the work did not happen** (issue #9).
`worktree_cleanup` and `worktree_abandon` take an optional `idempotency_key`: a repeat within 15
minutes replays the recorded outcome (`src/sidecar/idempotency.ts`) instead of acting again, and the
response is flagged `replayed`. A **rejected** operation is never recorded, so a genuine failure
stays retryable. `worktree_cleanup` additionally returns `removed[]` (path, branch, slug, pass)
alongside `cleaned`, so a retry is a _verified_ no-op rather than an ambiguous `0`.

⛔ `cleaned` is load-bearing for BACK-COMPAT — the deployed OpenCode plugin bundle reads only that
field. `removed` and `replayed` are additive; never make either one replace it.

⛔ **`worktree_sync` does NOT go through the sidecar.** `registerWorktreeSyncTool` calls
`manager.squashMerge()` directly in the MCP process (`mcp-tools.ts`); the client is used only to
_resolve_ the worktree. There is no `/worktree/sync` route, so the client-timeout failure class
cannot reach it — which is why it takes no idempotency key. It is nevertheless listed in
`DESTRUCTIVE_PATHS` (`src/sidecar/client-errors.ts`) so that adding such a route later cannot
silently skip the reconcile warning.

### Analysis Domain (`src/analysis/mcp-tools.ts`) — 4 tools

| Tool                | Purpose                                                                              |
| ------------------- | ------------------------------------------------------------------------------------ |
| `check_diagnostics` | Filtered TypeScript diagnostics with NEW/FIXED delta tracking                        |
| `impact_analysis`   | Expected vs unexpected changes, file-length violations, LOW/MED/HIGH risk            |
| `plan_impact`       | **Prospective** — same-wave file-overlap detection + reach on a plan's claimed files |
| `quality_report`    | tsc/eslint/prettier — auto-fixes ONLY a given `file`; project-wide is report-only    |

⛔ **`quality_report` never rewrites a project (D1 of `docs/plans/2026-09-24-hardening-sweep.md`).**
With `file`, the path is resolved against `project` and **refused outside it**
(`resolveQualityTarget`, `src/sidecar/quality-runners.ts`), then sent to the sidecar as an absolute
path: `eslint --fix <file>`, and `prettier --write <file>` only when `--check` exits **1**
(unformatted) — never on 2 (tool error). Without `file` it is **report-only**: it lists unformatted
files and ESLint error/warning counts, top rules and locations, and modifies nothing. Project-wide,
only `tsc` goes to the sidecar; **eslint/prettier run in-process** (`runQualityChecks`,
`src/analysis/mcp-tools.ts`), never through `/quality-check`, because a ≤1.38 sidecar still in
memory would answer them with `eslint --fix .` / `prettier --write .` (measured: 85 files on this
repo). The argv logic lives in `src/sidecar/quality-lint.ts`, the report shape in
`quality-summary.ts` / `src/analysis/quality-format.ts`. Tests use fake binaries that assert the
exact argv — never the real tools on repo files.

`plan_impact` is the prospective counterpart to `impact_analysis`, which is driven by
`git diff --name-only HEAD` and therefore answers "0 files changed" during planning. Its two halves
have **different epistemic standing and the output says so** (D4): same-wave overlap detection is
deterministic on the plan text, needs no injected `reach` and no code-graph tool, and is the only
enforcement of `spec-plan.md`'s otherwise prose-only rule; prospective reach is bounded by the
accuracy of the plan's `Files:` prediction and is rendered as a hint.

⛔ Reach is scored on **on-disk existence, never the verb**. `countTransitiveImporters` has no node
for a file that does not exist, and half this repo's plan corpus uses an inline `**Files:**` form
that states no verb at all — keying on `Create:` would score a plan of mostly-new files as LOW.
Non-existent targets are reported separately and explicitly unscored.

⛔ **Worktree ownership (`worktrees.owner`, V15).** `sentinal` rows (everything `worktree_create`
makes, and every pre-V15 row) behave as before. `external` rows — adopted with
`worktree_ensure({path, base, owner: "external"})`, e.g. an Orca worktree — are **never deleted by
Sentinal**: `worktree_abandon` _releases_ them (Sentinal's own runtime stopped, only files Sentinal
seeded removed — `worktree.env` unless tracked, `.env` only if untracked and byte-identical to the
rendered template, Sentinal's `.gitignore` entries only under its header — then `abandoned`);
cleanup's default pass marks them terminal without `branch -D`; the force pass skips any path with
an external row in any status (guard 6); `worktree_sync` merges, strips seeded files and marks
`merged` without removing dir or branch. Deleting one needs an explicit takeover
(`worktree_ensure --owner sentinal --path`). `worktree_ensure` is direct (no sidecar route), like
`worktree_create`, and is idempotent by slug; the same path under another slug/owner is
`ALREADY_EXISTS`, never a silent re-own. Setup runs through the injected `WorktreeConfig.runSetup`
(`runtimeWorktreeConfig()`), because `src/worktree` must not import `src/runtime`.

⛔ **Merge location (D3 of `docs/plans/2026-09-28-orca-orchestration.md`).** `worktree_sync`
squash-merges in the worktree that has the base branch checked out (e.g. an Orca coordinator's
checkout), else the main checkout as before; the chosen checkout must be clean for tracked files
(`DIRTY_MAIN_CHECKOUT` names the files). The tool reports `Merged in:`. `manager.squashMerge` still
returns only the commit; `squashMergeDetailed` returns `{commit, mergedIn, outcome}`.

### Orca Domain (`src/orca/mcp-tools*.ts`) — 11 tools

| Tool                   | Purpose                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orca_status`          | Detect Orca, resolve Orca vs subagents (header / `SENTINAL_ORCHESTRATION`), auth                                                                                                                                                                                                                                                                                       |
| `orca_dispatch`        | Ensure a Run; create tasks (deps) and prepared child worktrees — starts nothing; `repo` (prepare-child) creates it in another Orca-registered repo                                                                                                                                                                                                                     |
| `orca_start`           | Start ONE worker (≤45 s budget; `pending` + same `request_id` joins/replays); pre-warms listed agents (`start_path`: `prewarmed` / `agent` / `agent-fallback` / `replayed`); `retry_of` replaces a stopped/failed attempt (`retry_of_skipped: true` when the task is already `ready`); reports `delivery_confirmed`; `worker_access` (read-only dirs) when `prewarmed` |
| `orca_wait`            | One bounded wait (≤40 s + ≤10 s stall checks): `worker_done` + stalls (incl. `never-started`) + `attention` entries (no `evidence_id`) + `reclaimable` terminals; auto-acks heartbeat-only deliveries (≤3 rounds), otherwise no ack                                                                                                                                    |
| `orca_ack`             | Acknowledge a delivery                                                                                                                                                                                                                                                                                                                                                 |
| `orca_reply`           | Answer a worker's question: `orchestration reply` (`run_id`, `message_id`, `body`)                                                                                                                                                                                                                                                                                     |
| `orca_rebind`          | Rebind a Run to this coordinator terminal (`run-use`) after `consumer_fenced`; refuses `rebind_refused` while the old coordinator terminal is `connected: true`, unless `force`                                                                                                                                                                                        |
| `orca_stop`            | **DESTRUCTIVE** — stop a worker; needs a one-shot `evidence_id` from `orca_wait`                                                                                                                                                                                                                                                                                       |
| `orca_abandon`         | **DESTRUCTIVE** — `worker-abandon`, only when `worker-show` reports `stop_unknown` (a stop Orca could not prove); then `retry_of`                                                                                                                                                                                                                                      |
| `orca_release`         | **DESTRUCTIVE** — release a settled worker's terminal; after `retained`/`released`/`already_released` also closes the terminal Sentinal created for a pre-warmed start (never an Orca-created one)                                                                                                                                                                     |
| `orca_remove_worktree` | **DESTRUCTIVE** — `orca worktree rm` (no `--force`); one retry after a stale "Failed to delete worktree" refusal                                                                                                                                                                                                                                                       |

**Foreign-repo child worktrees** (`src/orca/dispatch-worktree.ts`, Phase 3 of
`docs/plans/2026-11-05-cross-project-scope.md`, verified live on 1.4.253 — `sentinal-orca-cli`
skill): a `prepare-child` task with `repo` (absolute, existing; validated in `orderDispatchTasks`,
only with `prepare-child`) runs `worktree create --repo path:<realpath> --name … --base-branch …
--no-parent --setup skip` — never `--parent-worktree` (Orca rejects both together). The selector
is matched literally against the registered path, hence the realpath. `repo_not_found` →
`repo_not_registered` naming `orca repo add --path <repo>`; Sentinal never runs it (Orca has no
removal command). A path-less result is resolved by `repo show` → `repo.id` + `worktree list`
(`repoId` + `displayName`), never `worktree show --worktree name:` (`selector_ambiguous` across
repos). The task's `next` adds `project=<repo>` to `worktree_ensure`.

⛔ **Direct-only, like Runtime**: Orca state lives in the Orca app, so `registerOrcaTools` ignores
`{client, store}` and shells out through one adapter (`src/orca/cli.ts`: parses the LAST JSON
document — mutations print pretty JSON, `check --wait` streams NDJSON keepalives on stderr; never
throws). Tests never run the real `orca` binary: inject the runner and replay
`src/orca/__fixtures__/`. ⛔ **Never stop, release or remove on absence** — `unverifiable` liveness
authorizes nothing; `orca_stop` refuses without a stall verdict (auth error, `exited`, idle past
10 min without `worker_done`, or `never-started`). Every mutation sends a UUID `--retry-request`.
`ensureRun` refuses a Run bound to another coordinator. MCP tool calls must stay under ~60 s, which
is why start and wait are split and bounded.

⛔ **The coordinator's identity comes from the caller** (issue #20,
`docs/plans/2026-12-18-orca-coordinator-handle.md`). On Claude Code and OpenCode 1 the MCP server is
the agent's child and inherits the right `ORCA_TERMINAL_HANDLE`. On **OpenCode 2** every
`sentinal mcp-server` is spawned by the shared `opencode serve --service`, so it carries the handle
of whichever terminal started that service, and Runs would bind there.

- **The parameter.** Every `orca_*` tool takes an optional `coordinator_handle`
  (`coordinatorHandleField`): the agent's own `$ORCA_TERMINAL_HANDLE`, read from its shell. The
  skills read it once and pass it to every call.
- **How it travels.** `coordinatorDeps` (`mcp-tools-shared.ts`) wraps the runner with
  `withTerminalHandle` (`cli.ts`), so every `orca` the call spawns, however deeply nested, runs with
  `ORCA_TERMINAL_HANDLE=<caller>`.
- ⛔ **Never as a flag.** Orca fences an explicit `--from`/`--terminal` naming any terminal other
  than the one attested by `ORCA_AGENT_LAUNCH_TOKEN` (`consumer_fenced`); the environment override
  is accepted (verified live on Orca 1.4.313). `ensureRun` therefore no longer sends `--from`.
- **Never forward the launch token**: it is a credential.
- **Reporting.** `orca_status` returns `detection.serverHandle` and `detection.handleMismatch`, and
  warns when the two differ. `orca_rebind` binds the Run to the caller's handle.
- **Without the parameter**, behaviour is unchanged: the server's own handle, no override.

⛔ **OpenCode has no transcript** (issue #12, `docs/plans/2026-09-29-orca-dropped-prompt.md`):
`worker-read --source auto` answers `source: "terminal"`, `fallbackReason: "provider_unsupported"`,
and only a terminal tail. Stall evidence for such workers comes from that tail
(`src/orca/stall-terminal.ts`): an auth failure on screen is `auth-error`, and `never-started` (the
brief was dropped) needs ALL of — live liveness, no `worker_done`, the agent's home screen visible,
the dispatch id absent from the joined tail, no heartbeat, and `dispatchedAt` (zone-less UTC,
`parseDispatchedAt`) older than `DEFAULT_NEVER_STARTED_MS` (3 min). `worker-show` is called only for
home-screen suspects and for gap-unverifiable rows (see below). Only OpenCode's home-screen signature was verified live; it needs BOTH the splash logo's top row and the input box's `┃  Ask anything…` placeholder, each at a line start, so an agent that merely prints or quotes the phrase is never taken for the home screen. A tail `auth-error` counts only in the provider's own wording, in the last 8 non-blank lines (the terminal's "final turn"). Every
evidence string is redacted (`redactCapabilities`), because the echoed preamble shows the `dcap_…`
capability. Recovery is `orca_stop`, then `orca_start({…, retry_of: <stopped dispatch>})`.
`orca_start` reports `delivery_confirmed: false` when the receipt says `turnStart`/
`prompt.observation` `unsupported` (OpenCode). `orca_wait` lists `reclaimable` dispatches (from the
same `worker-list`, `terminalState: "reclaimable"`), minus any this session already released.

⛔ **Unverifiable liveness → attention, never a stall** (issue #12 follow-up,
`docs/plans/2026-09-30-orca-unverifiable-never-started.md`). Orca's guide
(`orca skills get orchestration --reference recovery-and-cleanup`) says: "`unverifiable` liveness |
Keep waiting or inspect; never stop, abandon, retry, or release". `resolveLiveness`
(`src/orca/stall-liveness.ts`) follows Orca's precedence: the list's `projection.liveness` first;
for `unverifiable` with a reason in `GAP_REASONS` (`missing_status`, `capability_unsupported` —
client-side gaps), a positive `live`/`exited` verdict from `worker-show` outranks the row (then the
normal stall checks apply, with a normal `evidence_id`); `host_unavailable` (contact loss) never
consults `worker-show`. Anything else resolves to `absent`, which never produces a stall.
`collectStalls` (`src/orca/stall.ts`) therefore calls `worker-show` for gap-unverifiable rows too,
and returns `attention: AttentionEntry[]` beside `stalls`/`reclaimable`; `waitForSettlement` passes
it through (`[]` when stall collection failed). Two kinds:

- **`never-started-unverifiable`** — a brief that was probably dropped while Orca cannot verify the
  agent. Needs ALL of: `absent` liveness with a `GAP_REASONS` reason; the dispatch's **own**
  terminal live (`ownTerminalLive`: `worker-read` `status.liveness: "live"` with `terminal.handle`
  equal to `worker-show`'s `dispatch.assigneeHandle` or `worker.agentTerminalHandle`, OR
  `worker-show` `observation: {status: "live", exactWorker: true}` — PTY liveness, which may inform
  but never authorizes); the home screen; no dispatch id in the tail; no heartbeat; age over 3 min
  (`neverStartedEvidence`, shared with the `never-started` stall).
- **`orca-attention`** — an active row with `projection.attention.requiresAction` and no stall
  verdict, carrying `categories` and `nextAction` (argv or `null`). Rows whose categories are
  exactly `["unverifiable"]` are excluded: every healthy 1.4.209 OpenCode worker carries it.

Attention entries have **no `evidence_id`** and are never stored in `state.verdicts`, so
`orca_stop` refuses them (`stop_refused`). `orca_wait` (`src/orca/mcp-tools-wait.ts`) renders each
dispatch's entry once per session (`state.attentionReported`), never after release, with the Next
hint: tell the user; attention never authorizes `orca_stop`, `orca_abandon` or a retry. The shape
this was built for (Orca 1.4.209, Linux, issue #12): `worker-read` `fallbackReason:
"session_not_reported"`, `status.liveness: "live"` on the worker's own handle, the OpenCode home
screen in the tail, and a projection with `provider: null`, `liveness: unverifiable/missing_status`,
`attention: {categories: ["unverifiable"], requiresAction: true}` and `nextAction: {kind: "none"}`.

⛔ **`stop_unknown` → `orca_abandon`** (Task 9 of `docs/plans/2026-09-29-orca-dropped-prompt.md`, verified
live on 1.4.216): `worker-stop` answers `stop_unknown` when Orca has marked the worker's terminal
`user_owned`/`user_takeover` (seen on an idle OpenCode worker nobody typed into; cause unknown). The
dispatch stays `dispatched`, a second stop is `dispatch_inactive`, and `--retry-of` is refused.
`orca_stop` then names the recovery: ask the user → `orca_abandon` → `orca_start({…, retry_of})`.
`orca_abandon` (`src/orca/mcp-tools-abandon.ts`) is gated on Orca's own `worker-show`
(`worker.state === "stop_unknown"` or stage `stop_outcome_unknown`) — never on absence — so it cannot
abandon a healthy worker, and the gate survives a new session. Abandon fences the dispatch as
`failed` without touching processes or files; the old terminal stays retained.

A failed start's `cleanupAttempt` (`src/orca/dispatch-attempts.ts`) releases the attempt and **never
runs `orca terminal close` on an Orca-created terminal** — Orca's guide says never substitute it for
release; terminals of a `retained` release are reported in `unclosedTerminals`. `closedTerminals`
only ever lists terminals Sentinal itself created for a pre-warmed start (below).

⛔ **Pre-warmed start** (issue #13, `docs/plans/2026-09-30-orca-prewarmed-start.md`). `worker-start
--agent` pastes the brief once the terminal enables bracketed paste (~0.8 s), but OpenCode draws its
input box seconds later and silently drops anything pasted before it. So `startTask`
(`src/orca/dispatch-start.ts`) pre-warms agents listed in `SENTINAL_ORCA_PREWARM_AGENTS` (comma list,
default `opencode`; `none` or empty disables) when the placement is `current` or `{path}` —
`new-child` never pre-warms, it has no worktree yet. `prewarmTerminal`
(`src/orca/dispatch-prewarm.ts`): (1) `orca terminal create --worktree <sel> --command <agent> --title
worker-<task>`; (2) `terminal wait --for tui-idle`; (3) poll `terminal read --screen` every 500 ms
until `showsHomeScreen` (splash logo AND the framed `Ask anything…`), then 1 s of slack; (4)
`worker-start --terminal <h>` — never with `--agent`, the two are exclusive. Timeout 30 s
(`PREWARM_TIMEOUT_MS`); if the box never appears Sentinal closes its own terminal and falls back to
`--agent` (`start_path: agent-fallback`, `fallback_reason`). `orca_start` reports `start_path`
(`prewarmed` | `agent` | `agent-fallback` | `replayed`) and `prewarm: {terminal, readyMs}`.

- **Replays.** An in-process join or replay reuses the same handle (`state.startTerminals`, keyed by
  request id) — never a second terminal. A replay with **no local record** (e.g. after an MCP
  restart) never pre-warms: `request-show` decides — `completed` → the recorded receipt
  (`start_path: replayed`); `pending` → pending; `absent` → `start_outcome_unknown`, and **nothing is
  started** (absent is not proof nothing happened).
- **Closing Sentinal's terminals.** A failed pre-warmed attempt closes Sentinal's terminal only when
  the release answered `released`, `already_released`, `retained` or `not_needed`; after
  `release_pending`/`release_unknown`/an error it is reported in `unclosedTerminals`. A start that
  timed out keeps the terminal for the replay. `orca_release` closes the dispatch's Sentinal-created
  terminal (`state.createdTerminals`) after a `retained`, `released` or `already_released` answer.
  **Orca-created terminals are never closed.**
- **`retry_of` on a ready task.** When the caller's `retry_of` is refused `task_not_startable` with
  status `ready` and no unmet dependencies (its attempt already settled), the task is started
  plainly **once** with a fresh request id, reusing any pre-warmed terminal; the result carries
  `retry_of_skipped: true` and `retry_of_refusal`.
- **Measured** (macOS, 2026-09-30, OpenCode 1.18.33): bracketed paste on at ~0.8 s; the input box
  drawn at 3.3–3.5 s warm and 3.3–5.8 s in a new worktree (sentinal and passbot-platform); a paste
  before the box is dropped; 12/12 real `worker-start` first starts landed on macOS. Linux (#13): 9/9
  first starts failed; the box drawn at 5.2–6.6 s cold.
- **Known risk: Orca #17741 defect 2** — for `terminal create` terminals the dispatch capability can
  bind to the wrong pane (14/600 `worker_done` rejected in one report). **Off switch:
  `SENTINAL_ORCA_PREWARM_AGENTS=none`** (every start goes back to `--agent`).

**Open questions and limits** (`docs/plans/2026-10-02-orca-polish.md`). A worker's `ask` also
raises an `orca-attention` entry with categories `["input"]`; `orca_wait` hides it while that
dispatch has an open question (`state.openQuestions`, filled from `question` messages, cleared by
`orca_reply`), so the question is not reported twice. Any other `input`-only entry is still shown,
since a probe could not rule out Orca using `input` for a worker blocked at a local prompt.
Sentinal holds at most `maxActive` worktrees at once (default 5); `SENTINAL_WORKTREE_MAX_ACTIVE`
(a positive integer, read by `runtimeWorktreeConfig()`) raises it, so an Orca wave with more phases
otherwise adopts in batches. Recovering a stuck worker means closing its tab **in the Orca UI** —
after `orca terminal close` the release stays `release_unknown`.

⛔ **Worker directory access** (`docs/plans/2026-10-01-orca-worker-access.md`). OpenCode prompts
"Access external directory" for any path outside the worker's worktree (`external_directory`
defaults to `ask`), and "Allow always" lasts only for that session, so a worker reading the
coordinator's checkout stalled on a prompt. Fix: pre-warmed OpenCode workers are launched as
`env OPENCODE_CONFIG_CONTENT='<json>' opencode` (`env` so fish/csh/nushell accept it; POSIX single
quotes), built by `src/orca/worker-access.ts` (`opencodeLaunch`, `workerAllowDirs`). The JSON
**allows** `external_directory` `"<abs>/**"` for the coordinator checkout (`resolveWorkspaceRoot`)
and the main checkout (`resolveProjectIdentity`) — both injected by `src/mcp/server.ts`
`orcaWorkerDirs` as `deps.workerDirs`, so `src/orca` stays git-free — plus absolute entries of
`SENTINAL_ORCA_WORKER_ALLOW_DIRS` (comma list, `~` expanded, relative/empty ignored; `none` turns
the feature off). It **denies** `edit` with paths relative to the worker's worktree (`"<rel>/*"`),
at the top level **and** for the `build`, `plan`, `general` and `explore` agents. Nothing is
written to the user's config.

- **Verified** (OpenCode 1.18.34): `external_directory` takes absolute globs; edit patterns match
  `path.relative(worktree, file)`, so absolute denies never match; the last matching rule wins and
  agent rules come last (hence the per-agent denies); `*` matches deeper files too; a write from a
  `general` subagent was denied as well.
- **OpenCode 2** (2.5.1, spike F13 of `docs/plans/2026-12-15-opencode-2-support-spike.md`): edit
  rules match the **absolute realpath**, so a relative deny never fires (and a non-realpath
  `/var/…` deny misses a `/private/var/…` file). Each directory therefore also gets an absolute
  `"<realpath>/*": "deny"` in the same `edit` maps — inert on V1, as the relative one is on V2.
  V2 allows `external_directory` by default, so the allow half is redundant there. The V2 TUI
  home screen matches the unchanged signature (`terminal-read-home-v2.json`).
- **Skip rules.** The worker's worktree (the `{path}` placement, or the coordinator checkout for
  `current`) and any directory inside it get no rule, so a `current` worker gets only the main
  checkout and extra dirs. A directory with glob characters (`*?[]{}`) is skipped and reported in
  `opencodeLaunch`'s `skippedDirs`. All paths go through `realpath` (raw path if that fails) first.
- **Existing `OPENCODE_CONFIG_CONTENT`** in the MCP server's environment is merged into: a string
  `permission.edit` (e.g. `"allow"`) is wrapped as `{"*": …}` before the denies are added. A value
  that is not a JSON object means the feature is skipped (plain `opencode`). A value set only in
  the user's shell startup files is invisible to the MCP server and is **replaced** for workers;
  opt out with `SENTINAL_ORCA_WORKER_ALLOW_DIRS=none`.
- **Reporting.** `orca_start` adds `worker_access: {dirs, read_only: true}` (and a text line) only
  when `start_path` is `prewarmed` — never for `agent`, `agent-fallback` or `replayed`.
- **Limits.** Bash writes are not covered (edit rules cover edit/write/patch only). Workers that
  were not pre-warmed may still prompt: the `--agent` fallback, `new-child`, other agents,
  `SENTINAL_ORCA_PREWARM_AGENTS=none`, and Windows (plain command). A custom default agent with its
  own `edit: allow` could override the deny.

**Heartbeats.** `orca_wait` asks `check --types worker_done,escalation,question,heartbeat`: Orca
nudges the coordinator for every pending delivery, and heartbeats excluded by `--types` stayed
pending and nagged it. A heartbeat-only delivery is auto-acked and the wait continues (at most 3
rounds, within the caller's timeout; `heartbeats_acked`); in a mixed delivery they are counted as
`heartbeats: N` and the normal `orca_ack` covers them.

The `orca_*` tools stay Sentinal's own (rather than prose telling agents to run `orca`) because they
enforce the safety floor in code and integrate adoption, VERIFIED and merge. Shipped prose defers
every generic Orca rule (retry, release, stop, the worker contract) to the version-matched guide the
binary serves — `orca skills get orchestration [--reference <file>]` — which needs no installed
skill files.

### Runtime Domain (`src/runtime/mcp-tools.ts` + `lifecycle-mcp-tools.ts`) — 4 tools

| Tool             | Purpose                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `runtime_config` | Resolve/validate/interpolate `.sentinal/runtime.json` (up, readiness, down, isolation)          |
| `runtime_init`   | DRAFT a contract from compose/package.json/Procfile — never writes it                           |
| `runtime_up`     | Spawn `up` detached into an owned process group, write the pidfile, poll `readiness`            |
| `runtime_stop`   | **DESTRUCTIVE** — `down`, then SIGTERM→grace→SIGKILL to **that group only**, ownership-verified |

`runtime_up` / `runtime_stop` live in the sibling `src/runtime/lifecycle-mcp-tools.ts` (with the
preflight in `src/runtime/preflight.ts`) purely for length — `mcp-tools.ts` would have breached 400.
`registerRuntimeTools` calls `registerRuntimeLifecycleTools`, so `src/mcp/server.ts` needs no change
and the "one registration function per domain" rule below still holds.

⛔ **Direct-only, and deliberately so.** Unlike every other domain, `registerRuntimeTools` ignores its
`{client, store}` deps: this is a stateless fs read of a path derived from the tool's own `project`
argument, so the sidecar's warm SQLite/embedding/LSP state buys nothing. (`src/sidecar/client.ts` at
582/600 lines is a second, independent reason.) Do not "fix" the unused deps by adding a route. The
same holds for the two lifecycle tools: the ownership record is a **worktree-local pidfile**, checked
for staleness on read, so there is nothing warm to keep and no sweep to run (D5).

⛔ **`runtime_stop` is the only thing in the codebase that signals a process group**, and it asks
`src/runtime/ownership.ts` first, every time. **Never add a second signalling path.** If ownership
cannot be verified it must REFUSE — an unverifiable PID may have been recycled onto someone else's
process, which is the failure `pkill -f` embodies and this tool exists to replace.

### Project Domain (`src/project/mcp-tools.ts`) — 1 tool

| Tool              | Purpose                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `project_context` | Tech stack, directory layout, key commands, conventions (cached) |

## Design Rules

1. **All tool modules take `{ client, store }`.** If `client` (a `SidecarClient`) is provided, delegate to the sidecar to avoid hot SQLite open. Fall back to direct `store` only when no client is available.
2. **Tools are registered once per server.** `createSentinalServer()` calls all six `registerXxxTools()` functions; adding a new tool means editing the matching `src/<domain>/mcp-tools.ts` and nothing else.
3. **MCP tool names use `snake_case`** (e.g., `memory_search`, not `memorySearch` or `memory-search`). The MCP client prefixes them as `sentinal_<tool>` when surfacing to the agent.
4. **Read-only tools first.** Destructive tools (`worktree_sync`, `memory_maintain`) must be flagged clearly in their description for safety review.

## Testing MCP Tools

```bash
# Start the server manually and send a JSON-RPC request via stdio
bun run mcp

# Or drive it through the sidecar (since tools delegate when client is set)
bun test src/memory/mcp-tools.test.ts
bun test src/spec/mcp-tools.test.ts
```

## Smoke Test Checklist After Adding a Tool

- [ ] Tool registered in `src/<domain>/mcp-tools.ts`
- [ ] Tool appears in `createSentinalServer()` registration chain (via the domain's `registerXxxTools` function)
- [ ] Unit test added in `src/<domain>/mcp-tools.test.ts`
- [ ] Sidecar path added if the tool needs new HTTP routes (see `sentinal-sidecar.md`)
- [ ] Tool respects `{ client, store }` injection pattern
- [ ] Name uses `snake_case`
- [ ] **Counts above updated** — the domain table AND the header figure. Both are hand-maintained; `src/mcp/server.test.ts` asserts that a tool is registered, not how many there are.
- [ ] **`README.md`'s "Sentinal MCP Tool Catalog" updated too** — it carries the same figure and the same per-domain table, and the two drift independently.

### Run record — `runtime_up` / `runtime_stop` (2026-08-09)

| Item                        | Result                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| Registered in the domain    | ✅ `lifecycle-mcp-tools.ts`, called by `registerRuntimeTools` (`mcp-tools.ts:52`)                      |
| In `createSentinalServer()` | ✅ via `registerRuntimeTools` (`src/mcp/server.ts:67`) — asserted in `src/mcp/server.test.ts:92-93`    |
| Unit test                   | ✅ `src/runtime/lifecycle-mcp-tools.test.ts` (registration, idempotence, refusal, DESTRUCTIVE wording) |
| Sidecar route               | ➖ **None, by design (D5).** The ownership record is a worktree-local pidfile, not sidecar state       |
| `{client, store}` injection | ➖ Domain is direct-only, as documented above                                                          |
| `snake_case`                | ✅                                                                                                     |
| Counts updated              | ✅ header 33→35, Runtime table 2→4, and the same two in `README.md`                                    |
