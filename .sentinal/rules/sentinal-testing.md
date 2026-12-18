# Testing in Sentinal

Specifics about `bun test`, sqlite-vec preload, subprocess timeouts, and TDD expectations. Most of this differs from stock Bun/Jest docs.

## Runner: `bun test`, NOT Jest

Despite `package.json`'s description mentioning "jest", Sentinal uses **`bun:test`** (`bun test`). Tests import from `"bun:test"`, not `"@jest/globals"` or `"vitest"`.

```ts
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
```

## `bunfig.toml` Preload — sqlite-vec Native Addon

`bunfig.toml` preloads `src/memory/test-preload.ts`:

```toml
[test]
preload = ["./src/memory/test-preload.ts"]
```

The preload script loads **Homebrew SQLite** (macOS) before any `Database` instance is created, because default `bun:sqlite` cannot load the `sqlite-vec` extension. **Do not remove the preload** — memory/vector tests fail immediately without it.

If tests fail with `SQLITE_ERROR: not authorized` or `no such module: vec0`, the preload didn't run. Check:

- Test was launched through `bun test` (not `bun src/...test.ts` directly)
- `bunfig.toml` is in the working directory
- Homebrew SQLite is installed (`brew install sqlite`)

## Per-Test Timeouts — Subprocess Cascade Gotcha

Bun's default test timeout is **5 seconds**. Tests that spawn long-running subprocesses (tsc, eslint, prettier, sidecar spawn) will time out and — worse — can cascade-fail every subsequent test in the same describe block when a concurrency guard (e.g., `activeChecks.has(projectPath)`) stays locked.

**Always pass an explicit timeout as the 3rd argument to `it()`** when a test spawns subprocesses:

```ts
it("runs tsc check", async () => {
  const r = await post(base, "/quality-check", {
    projectPath,
    checks: ["tsc"],
    timeout: 60000, // subprocess timeout
  });
  expect(r.ok).toBe(true);
}, 60_000); // bun:test timeout MUST match subprocess timeout
```

See `.sentinal/skills/sentinal-test-timing/SKILL.md` for the full pattern (including the rolling-window date bug).

## Time-Dependent Tests

Never hardcode ISO dates in tests that interact with rolling-window filters (`Date.now() - 7*day`). Use dynamic offsets:

```ts
// BAD — breaks after 7 days
const timestamp = "2026-03-10T10:00:01Z";

// GOOD — always inside any sensible window
const timestamp = new Date(Date.now() - 60 * 60 * 1000).toISOString();
```

## TDD Enforcement on This Repo

Sentinal eats its own dog food. When editing `src/**/*.ts`:

- **The TDD guard blocks Write/Edit on an implementation file until a failing test exists in the corresponding `*.test.ts`.**
- Red → Green → Refactor: write a failing test first, then the implementation.
- Use `sentinal_tdd_status` / `sentinal_tdd_set_state` MCP tools (or the `sentinal hook shared tdd-guard`) to inspect state.
- Test files are exempt from both TDD guard and file-length limits. File length (`TEST_PATTERNS`,
  `src/utils/file-length.ts`): `.spec.ts`, `.test.ts`, `.test.tsx`, `.e2e-spec.ts`, `.e2e.ts`,
  `.spec-e2e.ts`, `.spec.js`, `.test.js`. TDD guard (`isTestFile`, `src/utils/tdd.ts`) also
  recognises `.e2e.ts` and `.spec-e2e.ts` (plus `.tsx`/`.jsx` and other-language conventions), so
  an e2e file is never treated as an implementation needing a companion test.
- **Parallel agents no longer reset each other's TDD state.** Auto-transitions are scoped to the
  test files the command named (`src/utils/test-run-scope.ts`); a full `bun test` is still
  project-wide, and a `-t`-filtered passing run never confirms GREEN. Still set `RED_CONFIRMED`
  immediately before the write — a full-suite run by another agent legitimately clears it.
- **CI runs** `bun run typecheck`, the plugin type-check, `bun run lint` and `bun run format:check`
  before the tests, on pushes to `main` and on pull requests.

## File-Length Limits Apply to Sentinal Too

- **Warn** at 400 lines.
- **Block** at 600 lines.
- Exempt: test files, generated files.
- If a file grows past 400 lines, split it by cohesion (one concept per file). See how `src/sidecar/` is organized into `routes.ts`, `quality-routes.ts`, `tdd-routes.ts`, etc.

### File-Length Exemption: `targets/opencode/plugins/sentinal.ts`

`targets/opencode/plugins/sentinal.ts` is **exempt from file-length limits** (now ~340 lines — the
OpenCode 2 work moved its logic into the shared engine `src/opencode/engine/`; the exemption is
kept). It applies to this one file only: the V2 adapter `sentinal-v2.ts` and the engine/V2 modules
under `src/opencode/` follow the normal 400/600 limits.

**Rationale (historical):** the V1 plugin used to colocate every hook handler and helper in one file (~1,500 lines before the engine extraction). Line count alone is still not a reason to refactor it.

**What this means in practice:**

- The file will not trigger block/warn from the file-checker hook.
- This exemption is enforced by the `PATH_EXEMPTIONS` constant in `src/utils/file-length.ts`.
- The DRY principle still applies: shared logic used by both Claude Code hooks AND the OpenCode plugin should be extracted to `src/opencode/*.ts` for testability and reuse. But **line count alone** is not a reason to refactor this file.

**Enforced by:** `PATH_EXEMPTIONS` in `src/utils/file-length.ts` — any path ending with `targets/opencode/plugins/sentinal.ts` returns `null` from `checkFileLength()`.

## Knowledge server E2E (opt-in, Docker)

`bun run e2e:knowledge` = `bun run build:cli && SENTINAL_E2E_KNOWLEDGE=1 bun test
./tests/e2e/knowledge/harness.spec-e2e.ts ./tests/e2e/knowledge-*.e2e.ts` (~70 s warm). Never part
of a bare `bun test` (`*.e2e.ts` / `*.spec-e2e.ts` names) nor of `bun run e2e`. Each file skips with
its reason without `SENTINAL_E2E_KNOWLEDGE=1`, Docker, the `pgvector/pgvector:pg17` image
(`SENTINAL_E2E_KNOWLEDGE_PULL=1` allows a pull) or the cached `Xenova/gte-small` model
(`$TMPDIR/sentinal-e2e-knowledge-models`, `SENTINAL_E2E_KNOWLEDGE_MODEL_CACHE`). Helpers:
`tests/e2e/knowledge/` (table in `sentinal-knowledge-server.md`).

- **Isolation.** One `phase8-`-named Postgres container per file (`pg.ts` refuses other names;
  removed by name, never `prune`); the server runs from source in its own temp home; each job is a
  sandbox. `scrubKnowledgeEnv` drops inherited `SENTINAL_KNOWLEDGE*`, `SENTINAL_PROJECT_ID`,
  `DATABASE_URL`, `PG*`, `OPENCODE*`; `assertKnowledgeEnvContained` refuses non-loopback URLs and
  paths outside the temp root. Every file ends with `assertNoRealEscape`.
- ⛔ **Never `Bun.spawnSync` a client CLI** while an in-process fake (fault proxy, IdP, fake model)
  must answer it: spawnSync blocks the test's event loop, so the fake never answers and the CLI
  times out. `job.cli()` / `job.hook()` are async for that reason.
- ⛔ **Spawn MCP servers with `cwd` = the job's checkout** (`tests/e2e/knowledge/mcp.ts`). The
  shared `McpTestClient` inherits the test's cwd (this repo), so the job's sidecar resolves the
  real repository as its launch project — against the test servers, with stray notifications.
- **Start the sidecar before driving hooks** (`job.startSidecar()`): a hook without one falls back
  to a local store and never routes.
- **Discovery beats `match`.** A project a server already holds is routed there by `/v1/locate`
  even when another server's `match` covers it — use a fresh origin per routing case.
- **Namespace rules need `displayName`.** A direct `POST …/observations` without it skips the rule
  step (409 lists every writable namespace instead of the rule matches).
- **OpenCode 2**: activate the location's plugin (`GET /api/plugin?location…` until `active`)
  before creating the session, or `session.created` is missed. **OpenCode 1** is a bundle smoke
  (`targets/opencode/dist/sentinal.mjs` + mock ctx in a `bun` subprocess), not a real binary.
- A product bug the E2E finds is escalated and pinned with `it.failing` naming its follow-up
  (today: "CLI ignores the D10 hard error for project-local server keys",
  `knowledge-routing.e2e.ts`).

## Running a Single Test

```bash
bun test src/memory/store.test.ts                     # single file
bun test --test-name-pattern "memory_search"          # filter by test name
bun test src/hooks/ --watch                           # watch a directory
```

Test discovery: bun picks up `**/*.test.ts` by default. No jest/vitest config needed.
