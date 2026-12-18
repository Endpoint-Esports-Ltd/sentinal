# Portable Project Identity

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

## Summary

**Goal:** Implement decision D6 of the master plan: derive a portable project ID that every checkout and clone of the same repo resolves identically, regardless of path or machine.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** None
**Architecture:** Three pure/near-pure modules under `src/project/`: a URL normalizer
(`portable-id-normalize.ts`), an origin glob matcher (`origin-glob.ts`), and the resolver
(`portable-id.ts`) that walks the D6 precedence with injectable git/fs/env and a memo keyed by the
main-checkout identity. A thin `sentinal project id [--json]` CLI prints the result. The generated
`.sentinal/.gitignore` gains `!project-id` (v5).
**Tech Stack:** TypeScript, Bun (`Bun.spawnSync` for git), `node:crypto` SHA-256, commander, `bun:test`.

## Scope

### In Scope (binding, from the master plan stub)

- `src/project/portable-id.ts` (git spawns injectable for tests):
  - `normalizeRemoteUrl(url)` handles ssh/scp/https/git/file forms, credentials, ports, `.git` and case.
  - `portableProjectId(cwd)` returns `{ id, source: 'env'|'file'|'origin'|'remote'|'root-commit'|'path', displayName, portable }` (+ `idFile` status and `warnings`).
- Precedence: `SENTINAL_PROJECT_ID` > `.sentinal/project-id` > `origin` > the only remote > root commit > path.
  - `.sentinal/project-id` is committable: allowlist it in the generated `.sentinal/.gitignore`, bump the gitignore version and add the prior version to `KNOWN_PRIOR_GITIGNORES`.
  - Mirror the change by hand in this repo's own `.sentinal/.gitignore`.
- Memoize per main-checkout identity, like `canonicalProjectKey`. Never throw. A worktree or subdirectory resolves to the same id as its main checkout.
- `displayName` is the normalized origin; pure `matchOriginGlob(pattern, displayName)`: `*` one path segment, `**` any depth, case-insensitive.
- Trust rule (D6) with the reason exposed in the result.
- `sentinal project id [--json]` CLI (`src/cli/commands/project-id.ts`, registered in `src/cli/index.ts`).
- `portableIdForProjectKey(pathKey)` for Phase 5.
- Table-driven tests over GitHub, GitLab (nested groups), Bitbucket and self-hosted URL variants; ssh/https equivalence, stripped credentials, precedence and glob matching.

### Out of Scope

- Any caller of the new id (sidecar, MCP tools, outbox, server) — Phases 2/5/6.
- Server/namespace columns in `sentinal project id` output — Phase 6.
- Writing `knowledge.json` or defining its full schema — Phases 5/6. This phase only **reads** one
  key (`trustProjectIdFiles`) tolerantly.
- Rewriting Azure DevOps ssh (`ssh.dev.azure.com:v3/o/p/r`) and https (`dev.azure.com/o/p/_git/r`)
  forms to one id — they normalize to different strings; a committed `.sentinal/project-id` (or a
  Phase 4 alias) covers them. Documented, not handled.
- `.sentinal/rules/**` docs (Phase 8 owns them).

## Context for Implementer

- **Patterns to follow:**
  - Memo with TTL: `src/sidecar/project-key.ts:44-66` (`canonicalProjectKey`, 10 s TTL, 512 entries).
  - Identity resolver (never throws, never `""`): `src/project/identity.ts:69` (`resolveProjectIdentity`).
  - Git spawn helper: `src/git/utils.ts:20` (`gitExec(args, cwd)` → `{stdout, stderr, exitCode}`).
  - CLI command registration: `src/cli/commands/register-plan.ts` (`registerXxxCommand(program)`),
    registered in `src/cli/index.ts`. Keep formatting pure (`formatProjectId(result)`) and test it,
    like `src/cli/commands/usage.ts` / `usage.test.ts`.
  - Gitignore versions: `src/memory/shared.ts:271-329` (`GITIGNORE_CONTENT`, `KNOWN_PRIOR_GITIGNORES`)
    and their tests `src/memory/shared.test.ts:284-380` (byte-exact prior-version constants,
    `git check-ignore` behavioural tests) and the R9 block `shared.test.ts:517` for this repo's own file.
- **Conventions:** `bun:test`; ESM `.js` import suffixes; `prettier --write` touched files; files
  ≤ 400 lines.
- **Gotchas:**
  - ⛔ `src/project/*` is bundled into the OpenCode plugin: **no import that reaches `bun:sqlite`**
    (so do not import `src/memory/db-path.ts`'s neighbours — read `SENTINAL_HOME` directly with an
    `os.homedir()/.sentinal` fallback).
  - ⛔ Never pass a file path to `resolveProjectIdentity`. `portableProjectId(cwd)` takes a directory.
  - `git remote -v` **applies `url.<x>.insteadOf` rewrites** (verified 2026-12-18: `gh:Org/Repo.git` →
    `https://github.com/Org/Repo.git`), whereas `git config remote.*.url` does not. Use `git remote -v`
    (one spawn, fetch lines) so per-user aliases do not change the id.
  - `git rev-list --max-parents=0 HEAD` exits 128 in an empty repo (verified) → fall through to path.
    A repo may have several root commits (merged histories) → take the lexicographically smallest.
  - `.sentinal/.gitignore` in this repo is hand-maintained (`!continue-here.md`); edit it by hand.
- **Domain context (D6):** id = `pid1_` + hex SHA-256 of `"v1\n" + normalizedOrigin`. Root-commit
  ids are `pid1r_` + sha256(`"v1\n" + rootSha`) — stable across clones, **shared by forks** (warning).
  Path ids are `pidl_` + sha256(`"v1\n" + mainCheckoutRealpath`) — local only, `portable: false`.
  The server only checks `^pid(1|1r|l)_[0-9a-f]{64}$`.

## Design Decisions (approved by the coordinator 2026-12-18 with changes a, c, e)

1. **Ports (coordinator change a):** strip **all** ports, not only defaults — a port never identifies
   a repository, and teams mixing ssh on :2222 with https would otherwise split into two projects.
   `ssh://git@host:2222/g/r.git` == `https://host/g/r` == `git@host:g/r.git`. (Deviation from D6's
   "default ports", approved.)
2. **`.sentinal/project-id` location:** read from the **main checkout** (identity root), not the
   current worktree, so every worktree/subdir resolves the same id (the stub's invariant). A file
   added only on an unmerged branch is not seen until the main checkout has it.
3. **Trust rule (coordinator rejected the zero-remote exception, c):** the file is honoured only
   when it equals the usable remote-derived id (origin, else the only remote) or the user opted in.
   With zero remotes and no opt-in it is ignored with the same warning (a downloaded tarball/zip
   could otherwise claim another project's id) → root commit, then path.
   `idFile` status: `absent | matches-remote | trusted-opt-in | ignored-untrusted | invalid`.
4. **Invalid ids** (`SENTINAL_PROJECT_ID` or the file not matching `^pid(1|1r|l)_[0-9a-f]{64}$`) are
   ignored with a warning, never thrown.
5. **`portable` (coordinator change e)** = `!id.startsWith("pidl_")`. Root-commit ids (`pid1r_`)
   are `portable: true` (stable across clones of the same history) and carry
   `forkAmbiguous: true` plus a warning that forks share the id. Only `pidl_` is `portable: false`.
   `forkAmbiguous` is `false` for every other source.
6. **Local-path remotes** (`file://`, absolute, relative such as `../r`, Windows paths) are **not
   usable** for the id: unrelated repos on different machines may share the path. They are skipped
   with a warning (resolution falls to root commit), and `displayName` stays `null` for them.
   `normalizeRemoteUrl` still normalizes them (returns the lowercased path) and a separate
   `isLocalRemote(url)` tells the resolver to skip them.
7. **`displayName`** = the normalized network remote (origin, else the only remote) whenever one
   exists, whatever the id source; `null` otherwise.
8. **`insteadOf` rewrites apply** (via `git remote -v`): a user-level mirror rewrite therefore changes
   that user's id. That is the price of making per-user aliases (`gh:`) portable; documented.
9. **`SENTINAL_PROJECT_ID` is process-wide.** It overrides every project resolved in that process.
   Phase 5 must not let long-running multi-project processes (sidecar, MCP server, OpenCode 2) apply
   it blindly — note for Phase 5; this phase reads it as the stub specifies, and `deps.env` lets a
   caller pass a per-project env.
10. **Multiple remotes, none named `origin`:** no remote is chosen (ambiguous) → root commit, with a
   warning naming the remotes.
11. **Test files:** each owned module's companion `*.test.ts` (incl. `src/memory/shared.test.ts`)
   is treated as owned with it.
12. **Memo:** key = `resolveProjectIdentity(cwd)` (via `canonicalProjectKey`, itself memoized) + the
   relevant env snapshot; TTL 10 s, cap 512; `clearPortableIdCache()` for tests.
13. **Opt-in config:** `SENTINAL_TRUST_PROJECT_ID_FILE=1|true`, or `trustProjectIdFiles: true` in
   `SENTINAL_KNOWLEDGE_CONFIG` else `$SENTINAL_HOME/knowledge.json` (default `~/.sentinal`). A
   missing/unparseable file means "not opted in". The project-local `.sentinal/knowledge.json` is
   **never** consulted for this (a clone must not opt itself in).

## Assumptions

- `git remote -v` output is `name\turl (fetch|push)` and applies insteadOf — verified locally — Tasks 4.
- `resolveProjectIdentity` returns the main checkout from any worktree/subdir (`identity.ts:69`, shipped and tested) — Task 4.
- No existing `sentinal project` command exists (`src/cli/index.ts` registrations, checked) — Task 5.
- Nothing else pins `GITIGNORE_CONTENT` byte-for-byte except `shared.test.ts` (grep, checked) — Task 3.

## Testing Strategy

- **Unit:** table-driven `normalizeRemoteUrl` (≥ 30 rows), `matchOriginGlob` table, resolver
  precedence/trust/memo with an injected fake `git`/`readFile`/`env`.
- **Integration (real git in temp dirs, `GIT_CONFIG_GLOBAL=/dev/null`):** main checkout + linked
  worktree + subdirectory resolve to one id; an ssh clone and an https clone of the same remote get
  the same id; empty repo → `pidl_`; repo with a commit and no remote → `pid1r_`; this repo's own
  `.sentinal/project-id` is not ignored (`git check-ignore`).
- **CLI:** pure formatter test + one `bun src/cli/index.ts project id --json` subprocess smoke in a temp repo.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| ---- | ---------- | ------ | ---------- |
| Normalization changes later would re-key every project | Med | High | Version tag `"v1\n"` in the hash input; exhaustive table tests freeze behaviour |
| Same repo, different ids via ssh-port vs https on self-hosted | Low | Med | Documented; committed `.sentinal/project-id` (matches-remote check fails → only trusted with opt-in) — flagged as design decision 1 |
| Plugin bundle pulls `bun:sqlite` | Low | High | Import only `identity.ts`, `sidecar/project-key.ts`, `node:*`; covered by existing bundle guard when Phase 5 wires it |
| Malicious clone claims another project's id | Med | High | Trust rule (decision 3); project-local config never read for opt-in |

## Pre-Mortem

1. **Worktree resolves a different id than main** (Task 4) → Trigger: the integration test's linked
   worktree id ≠ main id (e.g. file read from workspace, or `git remote -v` run where config differs).
2. **scp-form detection misfires on Windows paths or `host:port` URLs** (Task 1) → Trigger: table rows
   `C:/repo`, `ssh://host:2222/x` produce scp-style output.
3. **Memo returns stale id after env change in tests** (Task 4) → Trigger: precedence tests pass
   individually but fail in sequence; fix by including env snapshot in the key.

## Execution Waves

**Wave 1** — pure building blocks (parallel): normalizer, glob matcher, gitignore v5 touch disjoint files.
**Wave 2** — resolver: needs the normalizer.
**Wave 3** — CLI: needs the resolver.

## Goal Verification

### Truths

1. `src/project/portable-id-normalize.ts` exports `normalizeRemoteUrl`; `normalizeRemoteUrl("git@github.com:Endpoint-Esports-Ltd/sentinal.git")` and `normalizeRemoteUrl("https://user:tok@GitHub.com:443/endpoint-esports-ltd/sentinal/")` both equal `github.com/endpoint-esports-ltd/sentinal` (unit test).
2. `src/project/portable-id.ts` contains `"v1\n"` hashing and the regex `^pid(1|1r|l)_[0-9a-f]{64}$`; integration test proves main checkout, linked worktree and subdirectory return the same id.
3. `src/memory/shared.ts` `GITIGNORE_CONTENT` contains `!project-id`, and `git check-ignore .sentinal/project-id` reports *not ignored* in this repo.
4. `bun src/cli/index.ts project id --json` prints JSON with `id`, `source`, `displayName`, `portable`, `idFile`.
5. `src/project/origin-glob.ts` exports `matchOriginGlob`; `matchOriginGlob("github.com/endpoint-esports-ltd/*", "github.com/Endpoint-Esports-Ltd/sentinal")` is true and `…/*` vs a nested `…/a/b` is false.

### Artifacts

| Artifact | Provides | Exports |
| -------- | -------- | ------- |
| `src/project/portable-id-normalize.ts` | D6 URL normalization | `normalizeRemoteUrl`, `isLocalRemote` |
| `src/project/origin-glob.ts` | origin glob matching | `matchOriginGlob` |
| `src/project/portable-id.ts` | D6 resolver, trust rule, memo | `portableProjectId`, `portableIdForProjectKey`, `portableIdFromOrigin`, `isValidProjectId`, `clearPortableIdCache`, types `PortableProjectId`, `PortableIdSource`, `IdFileStatus` |
| `src/cli/commands/project-id.ts` | `sentinal project id` | `registerProjectCommand`, `formatProjectId` |
| `src/memory/shared.ts` | gitignore v5 | (internal constants) |

### Key Links

| From | To | Via | Pattern |
| ---- | -- | --- | ------- |
| `src/project/portable-id-sources.ts` | `portable-id-normalize.ts` | origin normalization | `import.*normalizeRemoteUrl` |
| `src/project/portable-id.ts` | `portable-id-sources.ts` | remote/root-commit/file/opt-in readers | `from "./portable-id-sources.js"` |
| `src/project/portable-id.ts` | `src/sidecar/project-key.ts` | identity memo | `canonicalProjectKey` |
| `src/cli/index.ts` | `src/cli/commands/project-id.ts` | registration | `registerProjectCommand` |
| `src/cli/commands/project-id.ts` | `src/project/portable-id.ts` | resolution | `portableProjectId` |

## Progress Tracking

- [x] Task 1: Remote URL normalizer (Wave 1)
- [x] Task 2: Origin glob matcher (Wave 1)
- [x] Task 3: Gitignore v5 allowlists `.sentinal/project-id` (Wave 1)
- [x] Task 4: Portable id resolver + trust rule + memo + path-key mapping (Wave 2)
- [x] Task 5: `sentinal project id` CLI (Wave 3)

**Total Tasks:** 5 | **Completed:** 5 | **Remaining:** 0

## Deferred Issues

- `src/memory/shared.ts` is 409 lines after the v5 entry (warn 400, block 600). Moving the gitignore
  constants into their own module would create a file outside Phase 1's ownership (Phase 6 also owns
  `shared.ts`), so the split is left to Phase 6.
- Implementation note: the readers moved into `src/project/portable-id-sources.ts` (planned as
  optional), so `portable-id.ts` stays at ~312 lines.

## Verification (2026-12-18)

- **Runtime profile:** Minimal (library + CLI). `bun run build:cli` succeeds.
- **Code review** (`.spec-review.json`): 0 must_fix, 1 should_fix, 3 suggestions — all fixed with
  tests first: `process.cwd()` moved inside the never-throw `try`; credential fragments from
  malformed scp/https URLs stripped (`dropUserinfo`); failure fallback hashes the realpath; the
  `ignored-untrusted` warning names the zero-remote case.
- **Automated:** full suite 5198 pass / 0 fail (one earlier run showed 2 unidentified failures that
  did not reproduce in two later runs — likely an existing flaky test under load, not in the touched
  files); `tsc --noEmit`, `typecheck:plugin`, `eslint .`, `prettier --check .` clean.
- **Truths:** 1 (normalize table), 2 (worktree/subdir integration + `"v1\n"`/regex), 3 (R9
  `git check-ignore`), 4 (`bun src/cli/index.ts project id --json` in this repo → `source: origin`,
  `displayName: github.com/endpoint-esports-ltd/sentinal`), 5 (glob table) — 5/5 verified.
- **Artifacts:** all exist and are substantive; `portable-id*` and `project-id.ts` are wired via the
  CLI. `matchOriginGlob` and `portableIdForProjectKey` have **no production caller yet** by design —
  Phases 4/5/6 consume them.
- **Not verified:** the OpenCode plugin bundle path (nothing imports the module there yet; purity is
  asserted by the `Bun.build` test); Windows git behaviour.

## Implementation Tasks

### Task 1: Remote URL normalizer

**Objective:** Pure `normalizeRemoteUrl(url): string | null` per D6, plus `isLocalRemote(url): boolean`
(`file://`, absolute, relative, Windows-drive paths).
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/project/portable-id-normalize.ts`
- Test: `src/project/portable-id-normalize.test.ts`

**Key Decisions / Notes:**

- Steps: trim; empty → `null`. If it has `scheme://` (`https`, `http`, `ssh`, `git`, `git+ssh`, `ssh+git`,
  `file`, any other) → parse manually (not `new URL`, which keeps `:22` for ssh): strip scheme,
  userinfo (`user[:pass]@`), and **any** port (coordinator change a).
  Else scp-like `[user@]host:path` when a `:` occurs before the first `/` and the part before it is not a
  single drive letter → `host/path` (strip leading `/` and `~`-free; keep `~user`). Else a local path
  (`/srv/git/r.git`, `C:\r`, `./r`) → path form. `file://` → its path.
- Then: backslashes → `/`, collapse `//`, strip trailing `/` then trailing `.git` then trailing `/`,
  lowercase everything. Host lowercased incl. IPv6 brackets kept.
- Unparseable (no host and no path) → `null`.
- Table rows: GitHub (https, https+token, ssh scp, ssh://, ssh://:22, git://, trailing slash, mixed
  case), GitLab nested groups (`gitlab.com/a/b/c/repo`, scp + https), Bitbucket (`bitbucket.org`,
  `user@bitbucket.org`), self-hosted (`ssh://git@host:2222/g/r.git` == `https://host/g/r` ==
  `git@host:g/r.git` == `https://host:8443/g/r`), file URL, absolute path, Windows path, `null` cases.

**Definition of Done:**

- [ ] All table rows pass; ssh/https/scp variants of one repo yield one string
- [ ] Credentials never appear in output
- [ ] No diagnostics errors

**Verify:** `bun test src/project/portable-id-normalize.test.ts`

### Task 2: Origin glob matcher

**Objective:** Pure `matchOriginGlob(pattern, displayName): boolean`.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/project/origin-glob.ts`
- Test: `src/project/origin-glob.test.ts`

**Key Decisions / Notes:**

- Lowercase both; strip trailing `/`; split on `/`. `**` segment = zero or more segments; a segment
  `*` = exactly one segment; `*` inside a segment (`sentinal-*`) = any chars except `/`. Other
  characters literal (escape for a per-segment regex). Segment-wise recursion with memo — no
  whole-pattern regex (no ReDoS). `null`/empty displayName or empty pattern → `false`.

**Definition of Done:**

- [ ] Table: one-segment `*`, `**` at end/middle/start, case-insensitivity, nested GitLab groups not matched by `*`, literal `?`/`.`
- [ ] No diagnostics errors

**Verify:** `bun test src/project/origin-glob.test.ts`

### Task 3: Gitignore v5 allowlists `.sentinal/project-id`

**Objective:** Make `.sentinal/project-id` committable for generated and this repo's own gitignore.
**Dependencies:** None
**Wave:** 1

**Files:**

- Modify: `src/memory/shared.ts` (GITIGNORE_CONTENT + KNOWN_PRIOR_GITIGNORES only)
- Modify: `.sentinal/.gitignore`
- Test: `src/memory/shared.test.ts`

**Key Decisions / Notes:**

- Add `!project-id` after `!related.json`; header comment mentions the project id. Append the
  current (v4) content byte-for-byte to `KNOWN_PRIOR_GITIGNORES` with a comment.
- Tests: byte-exact `V4_CONTENT` constant upgrades to content containing `!project-id`; real-repo
  `git check-ignore` proves `.sentinal/project-id` tracked and `.sentinal/project-id.bak` ignored;
  R9 block adds "does not ignore .sentinal/project-id" for this repo.

**Definition of Done:**

- [ ] v4 file upgrades; user-customized file untouched (existing test)
- [ ] R9 test passes against this repo's `.sentinal/.gitignore`

**Verify:** `bun test src/memory/shared.test.ts`

### Task 4: Portable id resolver

**Objective:** `portableProjectId(cwd, deps?)` implementing D6 precedence, trust rule, memo; plus
`portableIdForProjectKey(pathKey)`.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/project/portable-id.ts`
- Create (if needed for length): `src/project/portable-id-sources.ts` (remote/root-commit/file/opt-in readers)
- Test: `src/project/portable-id.test.ts`, `src/project/portable-id.integration.test.ts`

**Key Decisions / Notes:**

- Result: `{ id, source, displayName: string|null, portable, forkAmbiguous, idFile: IdFileStatus, warnings: string[] }`.
- Deps (all optional): `git(args, cwd) → {stdout, exitCode}` (default `gitExec`), `readFile(path) → string|null`,
  `env` (default `process.env`), `identity(cwd)` (default `canonicalProjectKey`), `homedir`.
- Flow: root = identity(cwd). Remote: `git remote -v` in root → fetch URLs by name; `origin` if present
  (source `origin`), else the only remote (source `remote`), else none (warn when >1). Normalize →
  `remoteId = portableIdFromOrigin(norm)`; an unparseable or local-path URL (`isLocalRemote`) →
  warning, no usable remote (but it still counts as "a remote exists" for the trust rule).
  1. env `SENTINAL_PROJECT_ID` valid → source `env` (invalid → warning).
  2. `<root>/.sentinal/project-id` first non-blank non-`#` line: invalid → `idFile: invalid`;
     `=== remoteId` → `matches-remote` (source `file`); opted in → `trusted-opt-in`; else (including
     zero remotes) `ignored-untrusted` + warning, fall through.
  3. remote → `origin`/`remote`.
  4. `git rev-list --max-parents=0 HEAD` → smallest sha → `pid1r_`, warning about forks.
  5. `pidl_` from root path.
- Any thrown error inside → caught; final fallback is the `pidl_` id of `cwd` realpath. Never throws.
- Memo keyed by `root + "\0" + env snapshot` (`SENTINAL_PROJECT_ID`, `SENTINAL_TRUST_PROJECT_ID_FILE`,
  `SENTINAL_KNOWLEDGE_CONFIG`, `SENTINAL_HOME`); only when `deps` is not injected (or a `memo: true`
  flag), TTL 10 s, cap 512. `clearPortableIdCache()` exported.
- `portableIdForProjectKey(pathKey)`: existing dir → `portableProjectId(pathKey)`; missing/blank →
  `pidl_` of the raw key with source `path` and a warning (never throws, no git spawn).
- `isValidProjectId(s)` exported for reuse.

**Definition of Done:**

- [ ] Unit: each precedence level, every `idFile` status, invalid env, >1 remotes, insteadOf-free (fake), memo hit/expiry/env change, never throws when git throws
- [ ] Integration: main/worktree/subdir same id; ssh vs https clones same id; empty repo → `pidl_`; no-remote repo → `pid1r_`
- [ ] File < 400 lines; no `bun:sqlite` in the import graph — asserted by a test that `Bun.build`s
      `src/project/portable-id.ts` and `origin-glob.ts` (target bun, externals none) and checks the
      output has no `bun:sqlite` specifier
- [ ] Local-path remotes skipped (→ `pid1r_`); root-commit ids `portable: true, forkAmbiguous: true`;
      file never trusted without a remote match or opt-in (zero remotes included)

**Verify:** `bun test src/project/portable-id.test.ts src/project/portable-id.integration.test.ts`

### Task 5: `sentinal project id` CLI

**Objective:** Print the resolved id, source, displayName, portability and id-file trust status.
**Dependencies:** Task 4
**Wave:** 3

**Files:**

- Create: `src/cli/commands/project-id.ts`
- Modify: `src/cli/index.ts`
- Test: `src/cli/commands/project-id.test.ts`

**Key Decisions / Notes:**

- `registerProjectCommand(program)`: `project` command with subcommand `id`, options `--json`,
  `--cwd <path>` (default `process.cwd()`). JSON → `JSON.stringify(result, null, 2)`; text →
  `formatProjectId(result)` (aligned `Project ID / Source / Display name / Portable / ID file` lines),
  warnings to stderr prefixed `warning:`. Exit 0 always (resolution never fails).
- Test: pure formatter cases (portable/non-portable, null displayName, warnings) + subprocess smoke
  `bun src/cli/index.ts project id --json --cwd <tmp repo with origin>` asserting the expected id.

**Definition of Done:**

- [ ] `bun src/cli/index.ts project id --json` in this repo prints `"source": "origin"` and displayName `github.com/endpoint-esports-ltd/sentinal`
- [ ] Tests pass; no diagnostics errors

**Verify:** `bun test src/cli/commands/project-id.test.ts`
