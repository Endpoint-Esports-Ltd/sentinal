# Dual-Target Changes — Claude Code + OpenCode

Sentinal ships as extensions for **both** Claude Code and OpenCode. Most functional changes need to land in both targets. This rule tells you when and how.

## The Core Principle

**Shared logic belongs in `src/`. Target-specific wiring belongs in `targets/<target>/`.**

If you're adding a checker, hook helper, MCP tool, memory feature, or CLI command — write it once in `src/` and register it twice (once per target).

## Platform Differences Cheat Sheet

| Feature           | Claude Code                                               | OpenCode                                                                          |
| ----------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Extension type    | Compiled hook scripts (Bun → JS)                          | Native TypeScript plugin (Bun runs `.ts` directly)                                |
| Event names       | `SessionStart`, `PreToolUse`, `PostToolUse`, `PreCompact` | `tool.execute.before/after`, `session.created`, `session.idle`                    |
| Tool block        | Exit code 2 + stderr                                      | `throw new Error("message")`                                                      |
| Formatters        | None in hooks — on-demand via `quality_report` (`file`)   | Built-in — OpenCode runs them automatically                                       |
| Context injection | Write to `.sentinal/compact-state.json`                   | Direct `output.context.push()` on `session.compacting`                            |
| Tool name seen    | Exact Claude Code name (`Write`, `Edit`, `Bash`)          | OpenCode lowercase names (`write`, `edit`, `bash`); MCP tools use their full name |
| Subagent MCP      | Per-subagent `mcpServers` frontmatter supported           | NOT supported — MCP scoping is global                                             |

### OpenCode 1 vs OpenCode 2

OpenCode is itself two targets now (details: `sentinal-opencode-v2.md`). Both run the shared engine
`src/opencode/engine/`; only the adapter differs.

| Feature        | OpenCode 1 (deprecated)                                        | OpenCode 2 (primary)                                                                                    |
| -------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Adapter        | `targets/opencode/plugins/sentinal.ts` (`SentinalPlugin`)      | `targets/opencode/plugins/sentinal-v2.ts` (`default {id, setup}`) + `src/opencode/v2/`                  |
| Artifact       | `plugins/sentinal.mjs` (config `plugin` entry) / npm package   | `plugins/sentinal/{index.js,package.json}` (auto-discovered directory)                                  |
| Instances      | One per session-ish (`sessionMode: "v1-eager"`)                | One per **location**, many sessions (`sessionMode: "v2-real"`)                                          |
| Tool hooks     | `tool.execute.before/after`; throws via `message.part.updated` | `ctx.tool.hook("execute.before"/"execute.after")`; throws arrive as `status: "error"`                   |
| Tool block     | `throw` in before (after: throw)                               | `throw` in before; **append** to the result in after (a throw discards the result)                      |
| Tool names     | `bash`, `task`, `filePath`                                     | `shell`, `subagent`, `path` — normalized to the V1 names before the engine                              |
| System context | `experimental.chat.system.transform`                           | `ctx.session.hook("context")`                                                                           |
| Stop guard     | `session.idle` event — advisory (log)                          | `ctx.session.hook("experimental.idle")` — **enforcing** (`ctx.session.synthetic`, ≤3 nudges/plan state) |
| MCP tools      | Direct tools                                                   | Code Mode — turned off for `sentinal` via `ctx.mcp.transform`                                           |
| LSP            | Runs `typescript-language-server`                              | None (config accepted, ignored)                                                                         |

## "Does this change need to touch both targets?" Decision Tree

1. **Editing pure logic in `src/` (checker, util, memory, spec, tdd)?** → Shared code, no target files needed. Both targets pick it up on next build.
2. **Adding a new MCP tool?** → Register it in the matching `src/<domain>/mcp-tools.ts`. The `createSentinalServer` factory (`src/mcp/server.ts:36`) registers all domains for both targets automatically.
3. **Adding/changing a hook behavior?** → Update the Claude Code hook in `src/hooks/` AND the OpenCode engine (`src/opencode/engine/`), which both OpenCode adapters share. Touch an adapter only for wiring (`targets/opencode/plugins/sentinal.ts` for V1, `src/opencode/v2/register.ts` for V2). See `sentinal-hooks-development.md` for the mapping.
4. **Adding a slash command?** → Edit `targets/claude-code/commands/<name>.md` and the OpenCode counterpart (`targets/opencode/commands/`, or `targets/opencode/skills/<name>/SKILL.md` for spec sub-phases) directly — there is no generator (see `sentinal-targets-vs-src.md`); keep parity baselines in mind (`sentinal-parity-baselines`).
5. **Changing permissions / settings?** → Update `targets/claude-code/settings.json` AND `targets/opencode/opencode.json` — these are separate files with different schemas.
6. **Adding a new shipped rule (`standards-*.md`)?** → Put the same file in both `targets/claude-code/rules/` and `targets/opencode/rules/`. They MUST stay in sync.

## Build & Verify Both Targets

```bash
bun run build:all    # builds both — run this before considering a dual-target change "done"
bun test             # shared logic tests cover both targets
```

For Claude Code hooks specifically:

```bash
bun run build:claude         # compiles src/hooks/*.ts → targets/claude-code/hooks/dist/*.js
bun run install:claude-code  # installs to ~/.claude/ via marketplace
```

For OpenCode plugin:

```bash
bun run build:opencode       # bundles sentinal.ts → dist/sentinal.mjs AND sentinal-v2.ts → dist/sentinal-v2/
bun run deploy:opencode      # builds + copies both to ~/.config/opencode/plugins/
bun run typecheck:plugin     # type-checks both adapters (the root tsconfig cannot see targets/)
sentinal doctor              # which artifact the installed OpenCode major loads, and its baked version
```

## Common Drift to Watch For

- **New MCP server in `.mcp.json` but not in `opencode.json`** — both files list MCP servers separately.
- **New hook in `hooks.json` but no OpenCode equivalent in the engine** — OpenCode won't get the feature.
- **Engine feature wired into only one OpenCode adapter** — V1 (`plugins/sentinal.ts`) and V2 (`src/opencode/v2/register.ts`) both have to call it.
- **Standards rule updated in one `targets/*/rules/` but not the other** — users on one platform miss the update.
- **Command edited in one target but not the other** — there is no generator to catch it; `src/cli/target-parity.test.ts` does.
