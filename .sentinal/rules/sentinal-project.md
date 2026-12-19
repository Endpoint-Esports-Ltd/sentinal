# Project: Sentinal

**Last Updated:** 2026-04-08

## Overview

Sentinal is a quality enforcement plugin for TypeScript, Angular, and NestJS projects that ships as extensions for both **Claude Code** and **OpenCode**. It runs as an intelligent hook pipeline that checks every file edit, enforces TDD, tracks specs, and provides a `/spec` plan-implement-verify workflow. See `README.md` for user-facing docs.

**Package:** `@endpoint/sentinal` (private registry: `https://npm.cloud.endpoint.gg/`)

## Technology Stack

- **Language:** TypeScript (strict mode, `noImplicitAny`, ES2022, `moduleResolution: bundler`)
- **Runtime:** **Bun ≥ 1.0** (NOT plain Node.js — many features depend on Bun APIs)
- **Test Runner:** `bun test` (bun:test, NOT jest)
- **Package Manager:** `bun` (see `bun.lock`)
- **MCP SDK:** `@modelcontextprotocol/sdk` 1.27.1
- **Native deps:** `sqlite-vec` (loaded via Homebrew SQLite in tests), `@xenova/transformers` (384-dim embeddings)
- **Validation:** `zod` 4.x
- **CLI framework:** `commander` 14.x
- **Release:** `semantic-release` (automated versioning via `.releaserc.json`)
- **Lint/format:** `eslint` 10.11.0 + `typescript-eslint` 8.70.1 + `prettier` 3.9.9, pinned
  devDependencies; flat config `eslint.config.mjs`, `.prettierignore` (CHANGELOG, `docs/**`,
  `.sentinal/*.json`, generated/dist paths). **CI gates them** (`.github/workflows/release.yml`,
  push to `main` and pull requests): `check-embed-assets` → `bun run typecheck` → plugin
  type-check → `bun run lint` → `bun run format:check` → tests. Run `bunx prettier --write <file>`
  on files you touch (or `bun run format`), never commit unformatted files. `typescript` is pinned
  `^5.7.0` (`bun add` would pick 7). Bun is pinned in CI (`1.3.10`).

## Directory Structure

```
src/                       # Shared TypeScript (consumed by BOTH targets)
├── analysis/              # check_diagnostics, impact_analysis, quality_report MCP tools
├── checkers/              # angular, nestjs, detect — framework validation (tsc/eslint/prettier are on-demand via quality_report)
├── cli/                   # Unified `sentinal` CLI (commander dispatcher + commands/)
├── config/                # Config loading
├── dashboard/             # TUI dashboard (10 files)
├── hooks/                 # Claude Code lifecycle hooks (stdin/stdout JSON I/O)
├── mcp/server.ts          # Universal MCP server — registers all tool modules
├── memory/                # SQLite + sqlite-vec vector store + embeddings + MCP tools
├── project/               # project_context MCP tool
├── session/ sessions/     # Session tracking, context window estimation
├── sidecar/               # Long-running HTTP sidecar (Unix socket preferred)
├── spec/                  # Spec workflow engine + MCP tools (spec_*)
├── tdd/                   # TDD cycle state + MCP tools
├── utils/                 # hook-output, file-length, tdd, git, shell
├── opencode/              # OpenCode helpers; engine/ (host-neutral, both plugins), v2/ (OpenCode 2 adapter)
├── knowledge/             # Knowledge server: protocol/, auth/, server/ (Postgres), client/ (sidecar)
├── orca/                  # Orca CLI adapter, dispatch engine, orca_* MCP tools
└── worktree/              # Git worktree management (create/adopt/ownership) + MCP tools

targets/                   # Target-specific wrappers (SHIPPED TO USERS — see sentinal-targets-vs-src.md)
├── claude-code/           # Compiled hooks, rules, commands, agents, .mcp.json
└── opencode/              # V1 + V2 plugin adapters, rules, commands, opencode.json

templates/                 # Command templates with {{placeholders}} — generated into targets/
deploy/                    # Knowledge server image, compose stack, Helm chart (ops guide)
scripts/                   # generate-commands.js, install.sh, release-build.mjs, embed-assets.mjs
docs/plans/                # /spec workflow plan files (YYYY-MM-DD-<slug>.md)
bin/sentinal.sh            # CLI shim
```

## Key Files

- `src/index.ts` — Barrel exports (the `@endpoint/sentinal` public API)
- `src/cli/index.ts` — CLI entry point (compiled to `dist/sentinal`)
- `src/mcp/server.ts` — MCP server factory (`createSentinalServer`)
- `src/sidecar/client.ts` — `SidecarClient.connect()` (Unix socket + HTTP fallback)
- `targets/claude-code/hooks/hooks.json` — Claude Code hook pipeline definition
- `targets/opencode/plugins/sentinal.ts` — OpenCode 1 plugin entry point (thin adapter)
- `targets/opencode/plugins/sentinal-v2.ts` — OpenCode 2 plugin entry point (`{id, setup}`)
- `src/opencode/engine/` — host-neutral OpenCode engine both adapters share
- `src/cli/commands/doctor.ts` — `sentinal doctor` (OpenCode major, plugin artifacts, sidecar)
- `targets/opencode/opencode.json` — OpenCode config template (MCP, LSP, permissions)
- `bunfig.toml` — Test preload for sqlite-vec (`src/memory/test-preload.ts`)

## Development Commands

| Task                       | Command                                                           |
| -------------------------- | ----------------------------------------------------------------- |
| Install deps               | `bun install`                                                     |
| Run all tests              | `bun test`                                                        |
| Watch tests                | `bun test:watch`                                                  |
| Run single test file       | `bun test src/path/to/file.test.ts`                               |
| Build Claude Code hooks    | `bun run build:claude` (→ `targets/claude-code/hooks/dist/`)      |
| Build OpenCode plugin      | `bun run build:opencode` (→ `targets/opencode/dist/sentinal.mjs`) |
| Build both targets         | `bun run build:all`                                               |
| Build CLI binary           | `bun run build:cli` (→ `dist/sentinal`)                           |
| Install to Claude Code     | `bun run install:claude-code`                                     |
| Install to OpenCode        | `bun run install:opencode`                                        |
| Deploy plugin to ~/.config | `bun run deploy:opencode`                                         |
| Run MCP server (stdio)     | `bun run mcp`                                                     |
| Memory CLI                 | `bun run memory`                                                  |

## Architecture Notes

- **Dual-target architecture** — shared `src/`, with target-specific wrappers in `targets/claude-code/` and `targets/opencode/`. Most changes need to land in both. See `sentinal-dual-target.md`.
- **OpenCode 1 and 2** — one engine (`src/opencode/engine/`), two adapters, two bundles
  (`plugins/sentinal.mjs` for V1, `plugins/sentinal/` for V2, both always installed). OpenCode 2 is
  primary, 1 deprecated. See `sentinal-opencode-v2.md`.
- **Knowledge server (optional shared memory)** — `src/knowledge/`: a Postgres-backed server
  (`sentinal knowledge-server …`) and a client that lives only in the sidecar. With a server
  configured, a project's memory/specs/notifications are keyed by a **portable project id**
  (`src/project/portable-id.ts`, from the git remote) instead of the local path; without one,
  local mode is byte-identical. Local client tables: migrations **V17** (`observations.uid` /
  `remote_id` / `visibility`, `outbox`, `knowledge_sync_state`, `knowledge_cache`,
  `remote_observations`, `knowledge_handles`) and **V18** (`knowledge_outbox_binding`,
  `knowledge_dead_letter`, `knowledge_spec_sync`, `knowledge_notification_mirror`). Deployment in
  `deploy/`. See `sentinal-knowledge-server.md`, `docs/knowledge-server.md`,
  `docs/knowledge-server-operations.md`.
- **Sidecar pattern** — `src/sidecar/server.ts` runs a long-lived HTTP server (Unix socket preferred). Hooks, the MCP server, and the OpenCode plugin all connect via `SidecarClient` to avoid per-invocation SQLite cold starts. See `sentinal-sidecar.md`.
- **Hook I/O protocol** — Claude Code hooks read JSON from stdin, write JSON to stdout. Exit code 2 with stderr = block. See `sentinal-hooks-development.md`.
- **MCP server** — single `sentinal` server exposing 28 tools across 6 domains (memory, spec, tdd, worktree, analysis, project). See `sentinal-mcp-servers.md`.
- **`.sentinal/` sidecar state** — runtime state (`compact-state.json`, `project-memory.json`) lives here, NOT in `.claude/` or `.opencode/`.
- **File length limits** — Sentinal enforces its own rules on itself: warn at 400 lines, block at 600 lines. Test files exempt.

## ⛔ Project Identity vs Workspace Root

Sentinal answers two **different** questions about "where am I", and conflating
them is a real bug that has shipped more than once. Both resolvers live in
`src/project/identity.ts`, are synchronous, never throw, and can never return
`""`:

| Function                      | Answers                     | Use for                                                           |
| ----------------------------- | --------------------------- | ----------------------------------------------------------------- |
| `resolveProjectIdentity(cwd)` | the **main checkout** path  | **STORAGE KEYS ONLY** — memory/spec/session rows, sidecar filters |
| `resolveWorkspaceRoot(cwd)`   | the **local checkout** root | **FILESYSTEM WRITES ONLY** — `.sentinal/` state, plans, artifacts |

**The one-line rule: identity → storage keys ONLY; workspace → filesystem
writes ONLY. A call site that needs both must call both.**

Why it matters in each direction:

- Using **workspace as a key** fragments a project's records — every linked
  worktree gets its own key, so observations recorded in a worktree are
  invisible from the main checkout (and vice versa).
- Using **identity as a write path** leaks state across checkouts — every
  worktree would write into the main checkout's `.sentinal/`.

### Audited worktree-local write sites (all four confirmed workspace-scoped)

| #   | Site                                                                      | Root it uses                                     | Verdict                          |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------- |
| 1   | `src/hooks/post-compact-restore.ts:33` (`compact-state.json`)             | `resolveWorkspaceRoot(input.cwd)`                | ✅ (changed — was `findGitRoot`) |
| 2   | `src/runtime/pidfile.ts:105-107` (`runtime.pid`)                          | explicit `worktreePath` param                    | ✅ unchanged                     |
| 3   | `src/worktree/slot-env.ts:27` → `worktree-config.ts:356` (`worktree.env`) | explicit `worktreePath` param                    | ✅ unchanged                     |
| 4   | `src/memory/shared.ts:37-39` (`project-memory.json`)                      | caller-supplied `project` (raw, never canonical) | ✅ unchanged                     |

Site 1 was **already worktree-scoped by accident**: `findGitRoot` ran
`git rev-parse --show-toplevel`, which answers "the worktree I am standing in".
It now says so explicitly, and additionally gains the non-empty-absolute
guarantee that `?? input.cwd` did not provide.

### The third resolver: the edited file's project (cross-project scope)

A session in repo A may edit files in repo B
(`docs/plans/2026-11-05-cross-project-scope.md`, Phase 1). Every **per-file**
row is keyed by the **file's** project; **session-level** state stays on the
session's. `src/project/file-project.ts` (free of `bun:sqlite`, bundled into
the plugin):

| Function                                | Answers                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `resolveFileProject(path, session)`     | `{identity, workspace, foreign}` of the repo that owns a file (or directory)    |
| `sessionRootsFromCwd(cwd)`              | the session's roots, each **lazy** and memoized (CC hooks: call once per hook)  |
| `groupTestScopeByProject(run, session)` | `src/project/test-scope-projects.ts` — one TDD scope per project a test run hit |
| `captureProject(event, session)`        | `src/project/capture-project.ts` — an observation's key + `sessionProject`      |

⛔ **Never pass a file path to `resolveProjectIdentity`**: git fails with a file
as cwd and the fallback returns the file's own realpath as the "project". The
resolver walks up the **filesystem** to the nearest `.git` entry (file or
directory — linked worktrees, submodules), compares its **realpath** with the
session workspace (same → session roots, **no spawn**), and only for another
repo calls the memoized `canonicalProjectKey` (one git spawn).
`foreign = identity !== session.identity`, so another worktree of the session's
repo is not foreign but has its own `workspace`, while a submodule or nested repo
(own `.git` entry) **is** foreign even inside the session repo (master decision 1). `sessionRootsFromCwd` finds the
workspace on the filesystem too (git fallback outside any checkout), so the
same-repo path costs exactly what it did before (measured below).

| Site                                                      | Key / root                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| CC `memory-observer`, `tool-failure-observer`             | `captureProject` (file → Bash effective cwd → session); buffer stays at `cwd`          |
| CC `tdd-guard`                                            | spec of the file's project, else (foreign only) the session's; fast paths first        |
| CC `tdd-tracker`                                          | test edit: file's identity; runs: per group, spec filter only for the session group    |
| CC `pre-edit-guide` + conflict (`preEditHookContext`)     | file's identity (direct fallback is now canonical — fixes subdirectory misses)         |
| CC `file-checker` (`fileCheckForEdit`)                    | Angular files: `detectFramework`/`ng build` in the file's workspace                    |
| OC guard / tracker / capture / thrown failures / pre-edit | same rules (`tddGuardLookup`, `transitionTddStateByProject`, `captureProject`)         |
| OC quality checks                                         | `detectFramework(fileProject(path).workspace)` for Angular files                       |
| OC `apply_patch` / `patch`                                | `toolFilePaths` → each patch target (`src/opencode/patch-paths.ts`) is guarded/checked |
| OC compaction autocontinue                                | RED rows inside the workspace **or** of a `touchedProjects` foreign identity           |

`apply_patch` `Delete File:` targets are guarded like any edit; a patch's capture
is keyed by its first target, but every target's project is marked touched.
`TestRunScope.cwd` is where the run ran (after `cd`, before the first test
segment); `effectiveCwd(command, cwd)` is a command's final cwd (`null` when the
shell must resolve it). A foreign TDD group is read **without** a spec filter —
its rows may carry the session's spec id from before it had its own plan.
Rows/memories written before this change keep their old (session) key; the
first tracker write with the file's identity re-keys a TDD row (`store.ts:211`).

Latency (`hyperfine`, slow path of `sentinal hook shared tdd-guard`, no spec,
macOS, 30 runs, medians): same-repo file 113.7 ms before → 115.0 ms after;
sibling-repo file 112.7 ms → 130.1 ms (one memoized git spawn for B's identity).

### Related projects and foreign rules (cross-project scope, Phase 2)

| Module                            | Role                                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/project/related.ts`          | `loadRelatedProjects(workspace)` — `.sentinal/related.json`; relative paths vs the MAIN checkout (`relativeBase`) |
| `src/project/foreign-rules.ts`    | `readProjectRules` / `rulesForFile` (`paths:` globs) / `formatForeignRules` (12k per project, pointers)           |
| `src/hooks/foreign-context.ts`    | CC: `foreignRulesHint` (PreToolUse, once per session+project), `clearInjectedRules` (compact, end)                |
| `src/opencode/foreign-context.ts` | OC: `createForeignContext` — rules kept in `system.transform` every turn (24k total), hints pushed once           |
| `src/memory/related-search.ts`    | `memory_search({scope: "related"})` fan-out, round-robin merge                                                    |
| `src/memory/restore.ts`           | `### Related projects` index (declared + undeclared via `metadata.sessionProject`)                                |

- `related.json` is allowlisted in `GITIGNORE_CONTENT` (v4); v3 is a `KNOWN_PRIOR_GITIGNORES`
  entry. ⛔ This repo's own `.sentinal/.gitignore` is hand-maintained (`!continue-here.md`) and
  never auto-upgrades — mirror generator changes by hand (`shared.test.ts` R9 tests catch drift).
- CC marker: `<session workspace>/.sentinal/injected-rules.json` only when the session workspace
  has a `.git`; otherwise `$SENTINAL_HOME/injected-rules/<session>.json` — never the home dir root.
  Shape `{ "<session_id>": ["<abs rule file>", …] }` — per RULE, so a `paths:` rule still arrives
  on the first edit it matches. `post-compact-restore` clears **before** its `compact-state.json` early return.
- Rule globs match `relative(file.workspace, file)` — the **foreign** checkout. Reads never inject.

### Canonical keys at the sidecar and `SpecStore` boundary (D3)

**Reads fail open, writes normalize** (D3 of
`docs/plans/2026-09-24-hardening-sweep.md`). The one implementation is
`src/sidecar/project-key.ts` (kept free of `bun:sqlite` — hooks and `SpecStore`
import it):

| Function                      | Line | Semantics                                                                                           |
| ----------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| `canonicalProjectKey(raw)`    | :53  | memoized `resolveProjectIdentity` (10 s TTL, 512 entries); blank returned unchanged, never resolved |
| `normalizeProjectKey(raw)`    | :72  | **WRITE** — blank/absent → `null`, caller must 400 (`MISSING_PROJECT_PATH`)                         |
| `normalizeProjectFilter(raw)` | :82  | **READ** — blank/absent → `undefined` = "all projects"; supplied → canonical                        |

⛔ Never resolve a blank value: `resolveProjectIdentity("")` substitutes the
sidecar's own `process.cwd()`, which is meaningless in a detached process.
Do **not** normalize `/project-context` or `/config/compaction` — those take
disk paths.

`SpecStore` canonicalizes at its **single write point** (`syncFromPlanFile`,
`src/spec/store.ts:80`; `syncAllPlans` resolves once per call, not one git spawn
per plan file) **and** on its project-keyed reads (`getCurrentSpec`,
`listSpecs`, slug lookups). Canonical writes with raw reads miss on macOS
(`/var` vs `/private/var`). A raw subdirectory/symlink key was what made the
Stop guard read a live plan as ownerless and block with "orphaned".

**`/tdd-state` `set` without a project is a 400** (D4 of
`docs/plans/2026-09-28-deferred-items.md`; inference was removed). The route
also logs `tdd-state set REJECTED: missing projectPath` and raises at most one
global warning per day (`notifyMissingTddProjectOnce`,
`src/sidecar/tdd-project-notify.ts`, source `tdd-missing-project`, in
`GLOBAL_NOTIFICATION_SOURCES`) — only a ≤1.37.1 client sends none, and it
swallows the error, so the notice is what makes the breakage visible.

### TDD bulk transitions are scoped to the tests that ran

`bulkTddTransition` (`src/sidecar/tdd-routes.ts:57`) and the Claude Code
tracker (`src/hooks/tdd-tracker.ts`, Cases 2/3) used to promote/clear **every**
row in the project on any failing/passing test output, so one parallel agent's
passing `bun test b.test.ts` deleted another agent's `RED_CONFIRMED` row.
Now (D1/D2 of the deferred-items plan):

- `testRunScope({command, cwd})` (`src/utils/test-run-scope.ts:233`, pure,
  bundled into the plugin) derives `{files, dirs, nameFiltered}` from the
  **command only** — never from output headers (a full run prints every file).
  No test file/dir named, or an unrecognised command → `files: null` →
  **project-wide** (a passing full suite means every RED test passed).
  `-t`/`--test-name-pattern`/`--grep` → `nameFiltered`: `confirm_green` is
  skipped.
- `rowMatchesTestScope` / `filterRowsByTestScope` (same file) match a row by
  `test_file_path`, `getExpectedTestPaths(file_path)`, reverse
  `getImplPathForTest(test)`, or directory prefix. The route and the CC hook
  use the same matcher.
- `POST /tdd-state/transition` takes optional `testFiles`/`testDirs`; `[]`
  means absent. Old sidecars ignore them (project-wide — acceptable).
- Both auto-trackers never downgrade `RED_CONFIRMED` to `TEST_WRITTEN` when a
  test file is re-edited (D3). Explicit `tdd_set_state` is unchanged.

### Restore splits key and workspace (D8) — formerly a conflation site

`mergeSharedObservations` (`src/memory/restore.ts:158`) used one `projectPath`
as both the storage key and the `readSharedMemory` disk prefix. It no longer
does: `RestoreOptions.workspacePath?` (`restore.ts:29`, defaults to
`projectPath`, so the public API is unchanged) is the local checkout that
`.sentinal/project-memory.json` is read from (`restore.ts:163`); `projectPath`
is only the key. `GET /context?project=&workspace=` — the sidecar canonicalizes
`project` for the key and takes the workspace from `workspace`, else
`resolveWorkspaceRoot(<raw project>)`, so an old CC hook sending its raw
worktree cwd gets canonical memories **and** that worktree's shared memory.
`SidecarClient.restoreContext(project, semanticQuery?, workspace?)`. Both CC
hooks and the plugin send identity + workspace. Before this, restore from a
linked worktree or subdirectory found **no** memories.

`handleCompactionAutocontinue` was the other conflation site; since v1.38.0 it
takes `{ identity, workspace }` and filters with `isInside()`. No known
conflation site remains.

### Known limitations of the identity migration

1. **Orphaned pre-migration rows.** Rows written before v1.37.1 were keyed by
   the checkout they were recorded in. ⚠️ _Corrected 2026-09-24:_ the two
   clusters previously reported here as "110 and 81 observations" were
   **sessions**, not observations — under deleted `.sentinal/worktrees/spec-*`
   paths there are 0 observations and ~300 ended sessions, which neither
   conflict detection nor ownership reads. The only stranded **observations**
   found were 97 under one Orca worktree on the maintainer's machine, repaired
   by hand (re-keyed with their vectors; plan
   `docs/plans/2026-09-24-orca-support-followups.md`, Task 1). No shipped
   backfill exists. List candidates with:

   ```bash
   # DB lives at $SENTINAL_HOME/memory.db, defaulting to ~/.sentinal/memory.db
   # (see src/memory/db-path.ts:34-52)
   sqlite3 "${SENTINAL_HOME:-$HOME/.sentinal}/memory.db" \
     "SELECT project_path, COUNT(*) FROM observations
       GROUP BY project_path ORDER BY 2 DESC;"
   ```

   Re-keying observations by hand must also update the vec0 auxiliary column
   `observation_vectors.project` (sqlite-vec supports `UPDATE` of an auxiliary
   column in place; `changes()` is unreliable on vec0 — verify with counts).
   Vectors are several chunk rows per observation, linked by the auxiliary
   `observation_id`, **not** by rowid. `/usr/bin/sqlite3` cannot load vec0; use
   Homebrew SQLite with `.load node_modules/sqlite-vec-darwin-arm64/vec0`.

2. ~~`specs.id` is not project-qualified.~~ **Resolved by migration V14 (D6)**
   — see "Project-qualified spec keys" below.

### Project-qualified spec keys (V14, D6)

- **`specs.id` = `<canonicalProject>::<slug>`** (`specKey`,
  `src/memory/spec-key.ts:17`). It is **opaque — never parse it**. The slug
  (bare plan filename, `slugFromFilename`, `src/spec/parser.ts:74`) lives in
  `specs.slug`, the project in `specs.project_path`, and
  `UNIQUE(project_path, slug)` (`idx_specs_project_slug`) makes that pair the
  real identity. Two projects with the same plan filename keep separate rows.
- **Public `Spec.id` stays the slug**, so every caller comparing it with a
  parsed plan (ownership, the plugin's owner check, `spec_metrics` default)
  keeps working. `Spec` also carries `key` (the stored id) and `projectPath`
  (`src/spec/types.ts:74-76`). Internal FK writers (e.g. `tdd-tracker`) use
  `spec.key`.
- **Resolution happens at the store boundary** (`src/memory/spec-key.ts`, in
  `memory/` to avoid a memory → spec import cycle), so an old plugin or agent
  sending a bare slug still writes the key:
  - `resolveSpecKey(db, value, project?)` (:31) — **lookups, strict**: exact
    stored id → that project's row for the slug (never another project's) →
    without a project, the slug only if exactly one project has it → else
    `null`. Never guesses.
  - `resolveSpecKeyForWrite` (:62) — **FK writers** (`store.ts`,
    `store-sessions.ts`, `worktree/store.ts`): the supplied project first, then
    a slug unique across projects (a write often carries a raw or inferred
    project). Ambiguous → refused: the raw value is passed through so the FK
    fails loudly, or `NULL` for notifications.
- `SpecStore.isSlugInProgress` (`src/spec/store.ts:426`) is deliberately
  **project-blind** — worktree cleanup's `isPlanActive` guard. A false positive
  only skips one removal; a false negative deletes work.
- **Runtime heal** (`healSameIdentityRows`, `src/spec/store.ts:243`): when
  `syncFromPlanFile` creates key K and no row K exists, same-slug rows whose
  project resolves to the same identity (linked-worktree keys V14 could not see
  through, or bare ids an old sidecar wrote after V14) are re-keyed onto K.
- An **old bare-id writer after V14 fails loudly** on the unique index rather
  than silently creating a duplicate (`migrations-v14.test.ts:194`).
- **V14** (`src/memory/migrations-v14.ts`): canonicalizes with a git-free
  strip of `/.sentinal/worktrees/spec-*` + `realpathSync`; collisions keep the
  newest `updated_at`, **delete** the loser's `spec_tasks`/`spec_events`
  (re-pointing would violate `UNIQUE(spec_id, position)`) and re-point its
  nullable references; records version 14 only after `foreign_key_check` shows
  no **new** violation against `specs` (pre-existing ones are baselined).
  ⛔ **V14 never throws out of the `MemoryStore` constructor**: a failure rolls
  back, logs, leaves 14 unrecorded and retries next start.
- ⛔ **`PRAGMA defer_foreign_keys` has no effect in autocommit** and resets at
  COMMIT. The five FKs to `specs(id)` have no `ON UPDATE CASCADE`, so every
  re-key goes through `withDeferredFks` (`spec-key.ts:100`), which sets the
  pragma as the **first statement inside** the transaction. `runMigrations`
  itself runs outside any transaction; `foreign_keys = ON` is set on every
  connection (`src/memory/store.ts:47`).
- The five FKs are declared in `src/memory/migrations-legacy.ts`: `spec_tasks`
  :90 (NOT NULL, `ON DELETE CASCADE`), `worktrees` :150, `notifications` :180,
  `tdd_cycles` :201, `spec_events` :217 (NOT NULL).

### Migration runner (D7)

`runMigrations` (`src/memory/migrations.ts:29`) runs **every unrecorded step**
in order — not "everything above `MAX(version)`" — so a step whose guard
declined (and therefore did not record itself) is retried instead of being
skipped forever once a later step records. Steps **below the lowest recorded
version** count as applied (a DB seeded at version N never recorded 1..N-1).
Silent when nothing is pending; backs up first unless the DB is fresh. V11
records only after verifying the column exists. Migrations are split:
`migrations-legacy.ts` (V1–V10), `migrations-v11.ts` … `migrations-v14.ts`,
`migration-helpers.ts`.

### Worktree slot pool is keyed on the canonical project

Since the orca-support follow-ups, `worktree_create` bases new worktrees off the
**main checkout** (`<main>/.sentinal/worktrees/spec-…`) from any checkout, and
every reader and writer of the slot pool uses the canonical project:

- `resolveSlotScope(projectPath)` (`src/worktree/slot-scope.ts:41`; `slots.ts`
  re-exports the split `slot-env` / `slot-scope` / `slot-pool` /
  `slot-messages` modules) runs **one**
  `git worktree list` **before** the allocator's `BEGIN IMMEDIATE`. ⛔ Never
  spawn git inside that transaction — it also runs on the read-only
  `worktree_detect` path and would block every other writer, hooks included.
- Live rows of the same repo stored under another key are re-keyed lazily,
  inside the transaction, by `store.unifyLiveKeys`. **Losers of a slot
  collision are set to `slot = NULL` before any re-key** — re-keying first
  raises `idx_wt_slot_live`, which `isSlotRace` misreads as a transient race and
  retries forever.
- A revealed collision keeps the slot on the oldest row; the loser is re-slotted
  after commit through the existing `tryAssignFreeSlot` + `worktree.env` path,
  with the `warnIfSlotMismatch` warning. Its seeded `.env` still holds the old
  slot's values until the user re-seeds it. This transient NULL is the one
  documented exception to "nothing in production writes slot = NULL".
- Squash-merge, abandon and cleanup run in the **main checkout**
  (`inMainCheckout(row)`, `src/worktree/merge-guards.ts`), derived from the
  worktree directory rather than the stored key, so legacy rows work too. H3
  refuses a dirty main checkout and restores its original branch; a `base`
  checked out in another linked worktree is refused up front with
  `BASE_CHECKED_OUT`.
- Cleanup guard 2 accepts `<any checkout of the repo>/<config.directory>`, so
  worktrees nested by earlier versions are reclaimable; guard 1 (branch prefix
  `sentinal/spec-`) still refuses foreign worktrees such as Orca's.
- Writing the worktree directory under the identity root is a deliberate
  exception to "identity → storage keys only".

### Worktree ownership and adoption (V15 — `docs/plans/2026-09-28-orca-orchestration.md`)

Creating a git worktree is now separate from the rest of Sentinal's worktree processing, so a
worktree another tool made (Orca) can be adopted:

- **`worktrees.owner`** (`sentinal` | `external`, default `sentinal`) and **`worktrees.slug`**
  (non-unique index `(project_path, slug)`), migration V15. `resolveBySlug` looks up `spec_id` →
  slug column → branch prefix, same project scoping. `Worktree.owner` is optional in the type:
  absent means `sentinal`, so always test `owner === "external"`.
- **`ensureWorktree`** (`src/worktree/adopt.ts`): no `path` → reconcile-or-create (today's
  behaviour); with a `path` → validate it is a worktree of this repo (not the main checkout, branch
  ≠ base), `baseCommit = merge-base`, insert with owner + slug + slot, `seedNonFatally`, then
  `setup`. Failures during seeding delete only the row — never the directory. Idempotent by slug.
- **External exits never delete**: abandon releases (`src/worktree/abandon.ts`), cleanup's default
  pass skips `branch -D`, force guard 6 skips any external path, merge keeps dir and branch
  (`src/worktree/merge.ts`). The only deletion sites are `abandon.ts` (Sentinal-owned branch),
  `cleanup.ts` (Sentinal-owned), `create.ts` rollback (create path only) and
  `merge-guards.ts` `removeMergedWorktree` (Sentinal-owned only).
- **Merge location**: the worktree holding the base branch, else the main checkout.
- **`setup`** in `.sentinal/runtime.json` (`src/runtime/setup.ts`, `runWorktreeSetup`): run once
  after create/adopt + seeding, slot-interpolated like `up`, output appended to
  `<worktree>/.sentinal/runtime.log`, a failure is a warning (never a rollback). A contract may
  declare only `setup`. This repo's is `bun install --frozen-lockfile`.

### Orca orchestration

`/spec` can run waves as Orca supervised workers (`src/orca/`; MCP tools in `sentinal-mcp-servers.md`).
`resolveOrchestrationMode` (`src/spec/orchestration-mode.ts`): plan header
`Orchestration: orca|subagents` wins; else `SENTINAL_ORCHESTRATION=auto|orca|subagents`
(default `auto`: Orca only when `ORCA_TERMINAL_HANDLE` is set, `orca status` is ready and
advertises `orchestration.contract.v1`). **Master plans** use Orca under `auto`: Orca creates each
phase's worktree (no agent), Sentinal adopts it as `external` and runs `setup`, then the worker
starts in it (`--worktree path:`). **Single plans** use Orca only with the header. A master phase whose child plan has `Repo:` runs in a worktree of **that** repo
(cross-project scope Phase 3): `orca_dispatch` `repo` (`--repo path: --no-parent`), adopted with
`project: <repo>`; the plan in the master's `docs/plans/` is a seed whose `Location:` points at the
copy committed in the phase worktree, and `spec_master_audit` follows it. Workers run the
coordinator's agent (`claude` / `opencode`). Verified in the spike: Orca enforces task
dependencies; a worker whose agent cannot log in goes silent (no `worker_done`), so `orca_wait`
reports stalls and the skill asks the user; the first `worker-start` can fail at
`agent_readiness` and one `--retry-of` recovers it; Orca child worktrees have no `node_modules`
until `setup` runs. A brief OpenCode dropped while booting (issue #12) surfaces as a
`never-started` stall read from the terminal tail; recovery is `orca_stop`, then
`orca_start({…, retry_of})`. When Orca reports the agent's liveness as `unverifiable` (1.4.209),
the same dropped brief is only an `attention` entry (`never-started-unverifiable`, no
`evidence_id`) that the coordinator reports to the user, because Orca's guide forbids stopping,
abandoning, retrying or releasing an `unverifiable` worker. To stop briefs being dropped in the
first place (issue #13), `orca_start` pre-warms agents in `SENTINAL_ORCA_PREWARM_AGENTS` (default
`opencode`) into an existing worktree: Sentinal creates the agent terminal, waits until its input
box is drawn, then runs `worker-start --terminal <h>`, falling back to `--agent` after 30 s; the
off switch is `SENTINAL_ORCA_PREWARM_AGENTS=none` (Orca #17741 pane-binding risk). With Orca's
`workspaceDir: .orca/worktrees` the worktrees live inside the repo, so `.orca/.gitignore`,
`eslint.config.mjs` (`.orca/**`) and `.prettierignore` (`.orca/`) ignore them. Generic Orca rules are not restated in Sentinal's prose: it defers
to the version-matched guide, `orca skills get orchestration [--reference <file>]`.

## Auto-capture, dedupe and notifications (hardening sweep)

- **Error→fix capture (D9).** "Is this output a failure?" is one pure
  classifier, `isErrorOutput(text, exitCode?)` in
  `src/memory/error-classifier.ts:66` (re-exported by `capture.ts`). Failure
  counts must be **non-zero** (`/\bfail\b/` matched every passing ` 0 fail`); a
  known exit code overrides the text heuristics. An error is **consumed** by the
  fix it produces (`consumedBy` marker on the buffered event, per rule —
  persisted in CC's `<cwd>/.sentinal/event-buffer.json`, in memory in the
  plugin); the current event is excluded from the look-back; edits to
  `.md`/`.mdx`/`.markdown` or `docs/` never count as fixes
  (`DOC_PATH_PATTERNS`, `capture.ts:101`). Before this, 52% of one user's
  memories were false "Fixed issue in X" rows.
- **Server-side dedupe (D10).** `src/memory/dedupe-signature.ts` (pure) signs an
  observation when `metadata.source` is `auto-capture` / `auto-capture-failure`
  or `metadata.dedupeKey` is set: `sha1(type | normalizeVolatile(title) |
normalized content or "key:"+dedupeKey)`. The normalizer strips durations,
  counts, hashes, version banners, temp paths, timestamps and a truncated
  section's partial last line. `MemoryService.addObservationDeduped`
  (`src/memory/service.ts:141`) collapses repeats within 30 min (auto-captured
  `fix` rows also by same project + title within 5 min) into `occurrences` /
  `lastSeen`, with no re-embed. `POST /observation` always takes the deduped
  path, as does the CC direct fallback; manual observations are never signed.
  `instructions-loaded` sends `dedupeKey: file_path`.
- **Notifications carry a project (D5).** `POST /notification` takes an
  optional `projectPath` (absent → `NULL`/global, blank → 400, else canonical).
  Warning producers set project + `source`: `spec_notify` (`spec-notify`),
  `stop-failure`, `config-change` (only for files inside the workspace).
  Info producers stay `NULL`. A `NULL`-project notification surfaces in the
  session-start digest only if its source is in `GLOBAL_NOTIFICATION_SOURCES`
  (`src/hooks/session-notifications.ts:30` — retire skew + `vector-init`).

## ⛔ Claude Code hook payloads — verified facts

- **Bash `tool_response` is `{stdout, stderr, interrupted, isImage, …}`. There
  is no `output` field.** Read it through `bashOutputOf(input)`
  (`src/utils/hook-output.ts`), never `tool_response.output`. Until the
  orca-support follow-ups, three hooks read `output`, so on Claude Code the TDD
  tracker had never auto-confirmed RED or GREEN and error→fix capture had never
  seen a failed command.
- **`PostToolUse` fires only on success.** A non-zero Bash exit fires
  **`PostToolUseFailure`** with `error` (`"Exit code N\n…"`, may be
  middle-truncated or a bare message), `is_interrupt?`, `tool_use_id`,
  `duration_ms?`. It does not fire for validation rejections or permission
  denials. Sentinal registers `tdd-tracker` and `tool-failure-observer` on it.
- Test-outcome indicators must require a **non-zero** count: every passing bun
  run prints ` 0 fail`. `/\d+\s+fail/` read every passing run as a failure, so
  GREEN never fired on either target.
- A `PostToolUseFailure` capture must redact **before** classifying: the
  classifier truncates titles, and a truncated secret can slip under the
  redactor's minimum token length.

## OpenCode tool failures — verified on 1.18.32

Non-zero bash exits arrive in `tool.execute.after` with `metadata.exit` and
finish `completed`. Tools that **throw** (edit mismatch, missing file, schema
error, permission rejection, a plugin's own `tool.execute.before` throw) skip
`tool.execute.after` entirely and surface only on the `event` hook as
`message.part.updated` with `part.type === "tool"` and
`part.state.status === "error"`. The real `properties` is
`{sessionID, part, time}`, not the SDK 1.4.7 typing. De-duplicate on `part.id`,
never `callID` (provider-issued; it repeats across parts).

## Release build

The release also bakes the version into
`targets/claude-code/.claude-plugin/plugin.json` (`scripts/cc-plugin-version.mjs`:
`bakePluginVersion`, `verifyPluginVersion`) **before** `buildOpencode` /
`embed-assets` (which embeds that file as `EMBEDDED_CC_PLUGIN_JSON`), and fails
unless both the file and the embedded copy carry it. The file is in the
`@semantic-release/git` assets. Claude Code uses the plugin version as its
update/cache key; the committed file always equals `package.json`'s version.

`.releaserc.json` runs `@semantic-release/exec` (`release-build.mjs`) **before**
`@semantic-release/npm` bumps `package.json`. Anything that reads the version
from `package.json` during prepare gets the **previous** release's version —
which is how every OpenCode plugin from `b0a907c` (2026-03-10) to v1.38.0
shipped reporting the prior version. Build with an explicit version
(`scripts/build-opencode.mjs <version>`); `release-build.mjs` fails the release
unless both `targets/opencode/dist/sentinal.mjs` and `src/cli/embedded-assets.ts`
bake it. The npm tarball is unaffected (`prepack` runs after the bump).
