# Portable Project Identity

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Implement decision D6 of the master plan: derive a portable project ID that every checkout and clone of the same repo resolves identically, regardless of path or machine.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** None

## Scope (from master plan)

- `src/project/portable-id.ts` (git spawns injectable for tests):
  - `normalizeRemoteUrl(url)` handles ssh/scp/https/git/file forms, credentials, ports, `.git` and case.
  - `portableProjectId(cwd)` returns `{ id, source: 'env'|'file'|'origin'|'remote'|'root-commit'|'path', displayName, portable }`.
- Precedence: `SENTINAL_PROJECT_ID` > `.sentinal/project-id` > `origin` > the only remote > root commit > path.
  - `.sentinal/project-id` is committable: allowlist it in the generated `.sentinal/.gitignore`, bump the gitignore version and add the prior version to `KNOWN_PRIOR_GITIGNORES`.
  - Mirror the change by hand in this repo's own `.sentinal/.gitignore`.
- Memoize per main-checkout identity, like `canonicalProjectKey`. Never throw. A worktree or subdirectory resolves to the same id as its main checkout.
- `displayName` is the normalized origin (e.g. `github.com/endpoint-esports-ltd/sentinal`). It is only a hint: D10 server `match.origins` and D9 auto-assignment rules use it, but the project id is the authority. Add a pure `matchOriginGlob(pattern, displayName)` helper here: `*` matches one path segment, `**` matches any depth, case-insensitive.
- Trust rule (D6): a committed `.sentinal/project-id` that differs from the origin-derived id is ignored with a warning unless the user opts in (`trustProjectIdFiles` in the user's `knowledge.json` or `SENTINAL_TRUST_PROJECT_ID_FILE=1`). Expose the reason in the result.
- Add a `sentinal project id [--json]` CLI command (`src/cli/commands/project-id.ts`, registered in `src/cli/index.ts`, which this phase owns in Wave 1). It prints the id, source, displayName and trust status. Phase 6 later adds the resolved server and namespace.
- Add `portableIdForProjectKey(pathKey)` so Phase 5 can map existing local path keys and `related.json` entries.
- **Files (owned):** `src/project/portable-id*.ts`, `src/project/origin-glob*.ts`, `src/cli/commands/project-id*.ts`, `src/cli/index.ts`, `src/memory/shared.ts` (gitignore allowlist only), `.sentinal/.gitignore`.
- Write table-driven tests over GitHub, GitLab (nested groups), Bitbucket and self-hosted URL variants. Cover ssh/https equivalence, stripped credentials, precedence and glob matching.
