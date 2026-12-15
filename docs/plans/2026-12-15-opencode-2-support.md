# OpenCode 2.0 Support Implementation Plan

Created: 2026-12-15
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** Sentinal works on OpenCode 2.x as its primary OpenCode target, while OpenCode 1.x (deprecated) keeps working from the same install.

**Architecture:** The 1669-line V1 plugin's logic moves into a host-neutral **engine** (`src/opencode/engine/*`) with per-session state. Two thin adapters use it: the existing V1 hook factory (`targets/opencode/plugins/sentinal.ts`, unchanged contract) and a new native V2 plugin (`targets/opencode/plugins/sentinal-v2.ts`, `export default { id: "sentinal", setup(ctx) }`). They ship as **two bundles**: `~/.config/opencode/plugins/sentinal.mjs` (V1, loaded via the existing config `plugin` entry) and `~/.config/opencode/plugins/sentinal/index.js` (V2, auto-discovered as a plugin directory). Config, agents, commands and skills stay in V1 shape, which V2 normalizes in memory.

**Tech Stack:** TypeScript, Bun (build + `bun:test`), OpenCode V2 Promise plugin API (`@opencode/plugin` 2.5.1, **type-only**), OpenCode V1 legacy hooks, Orca CLI.

## Scope

### In Scope

- Spike against a real OpenCode 2.5.1 in an isolated temp HOME, recording every behaviour the port relies on.
- Engine extraction with per-session state (V2 runs ONE plugin instance per location for many concurrent sessions).
- V1 adapter rewritten on the engine, behaviour-preserving (existing `sentinal.test.ts` stays green).
- Native V2 adapter: tool hooks, `context`/`compaction`/`experimental.idle` session hooks, event subscription, `sentinal_tdd_status` tool via `ctx.tool.transform`.
- **Enforcing** stop-guard on V2 (`experimental.idle` + `ctx.session.synthetic`), with a loop guard; V1 stays advisory.
- Second bundle: build, embed, release version-bake verification, purity/export guards.
- Installer / uninstaller / reinstall for both artifacts (binary and npm mode); OpenCode version detection reported by install, a new user-facing `sentinal doctor`, and the dev script `check-versions.sh`.
- Orca workers on OpenCode 2: TUI home-screen signature and worker-access permissions.
- Isolated E2E against `@opencode/cli@2.5.1`.
- Docs: README, `.sentinal/rules/`, the `sentinal-opencode-api-source` and `sentinal-live-smoke` skills.

### Out of Scope

- **Loading Sentinal on V2 as an npm _package_ plugin** (`plugins: ["@endpoint/sentinal"]`). V2 package plugins load the package's `.`/`./server` export, and `.` is the library barrel. Instead, npm-mode installs also extract the self-contained `plugins/sentinal/` directory (Task 8).
- **V1 `experimental_workspace` adaptor on V2.** V2's `ctx.worktree.transform` replaces the git worktree strategy globally; it is not the same concept. V1 keeps registering it; V2 does not.
- Converting shipped `targets/opencode/opencode.json`, agents or commands to native V2 shapes. V2 reads V1 shapes, and V1 would reject V2-only keys.
- LSP on V2 (V2 accepts `lsp` config but runs no language servers — documented only).
- Dropping V1 support.

## Context for Implementer

> Write for an implementer who has never seen the codebase.

- **Read first:** `.sentinal/rules/sentinal-project.md` (identity vs workspace — `resolveProjectIdentity` for storage keys only, `resolveWorkspaceRoot` for filesystem writes only), `.sentinal/rules/sentinal-hooks-development.md`, `.sentinal/rules/sentinal-dual-target.md`, and the skill `sentinal-opencode-api-source` (bundle purity: the plugin bundle must never reach `bun:sqlite` / `src/memory/store.ts`; the root tsconfig does not see `targets/` — use `.sentinal/skills/sentinal-opencode-api-source/scripts/typecheck-plugin.sh`).
- **Current V1 plugin:** `targets/opencode/plugins/sentinal.ts` (1669 lines, exempt from file-length limits via `PATH_EXEMPTIONS` in `src/utils/file-length.ts`). Map of what moves where:
  - `:307-337` `sidecarTddGuard`, `:747-810` `tool.execute.before` → engine `tool-before.ts`
  - `:354-426` `sidecarTddTrack`, `:812-1109` `tool.execute.after` → engine `tool-after.ts`
  - `:438-626` failure capture (`failureInputFromPart`, `failureObservation`, `captureFailedPart`) → engine `tool-failure.ts`
  - `:1111-1222` `experimental.session.compacting` → engine `compaction.ts`
  - `:1224-1307` `experimental.chat.system.transform` → engine `context.ts`
  - `:1309-1558` `event` (`session.created/updated/deleted`) and `:528-744` init → engine `lifecycle.ts` / `engine.ts`
  - `:1560-1637` `session.idle` stop decision, `:1646-1660` `compaction.autocontinue` → engine `idle.ts`
  - `:1663-1665` native tool → `src/opencode/native-tdd-status.ts` (already extracted)
- **Already-extracted helpers to reuse, not duplicate:** `targets/opencode/plugins/sentinal-helpers.ts` (`resolvePluginRoots`, `tddGuardLookup`, `transitionTddStateByProject`, `getPreEditGuide`, `checkSessionConflict`), `src/opencode/*` (`compaction-autocontinue.ts`, `compaction-context.ts`, `foreign-context.ts`, `patch-paths.ts`, `session-liveness.ts`, `plugin-dispose.ts`, `native-tdd-status.ts`, `dashboard-ensure.ts`). The engine may import `sentinal-helpers.ts`, but prefer moving it to `src/opencode/engine/helpers.ts` (with its test) if the import direction `src/ → targets/` would otherwise appear.
- **Per-session state:** the V1 plugin keeps one `sessionId`, `notificationDigest`, `toolCallCount`, `eventBuffer`, `seenFailureParts`, `touchedProjects`, `foreignContext` per plugin instance. V2 serves many sessions per instance, so the engine keeps a `Map<sessionID, SessionState>` (bounded, LRU-evicted, e.g. 64 entries) plus instance-wide state (sidecar client, roots, observation queue drain flag). V1 resolves its sessionID the way it does today (eager `opencode-<ts>` id, replaced on `session.created`/`session.updated`) and passes it to the engine.
- **V2 API facts (from `@opencode/plugin@2.5.1` `dist/promise/*.d.ts`, verified 2026-12-15):**
  - `Plugin = { id: string; setup(ctx): Promise<Cleanup|void> }`; `Plugin.define` is the identity function, so a plain object works with **no runtime import** of `@opencode/plugin`.
  - `ctx.location.{directory, project.{id,directory,canonical}}` replaces V1 `directory`/`worktree`.
  - `ctx.tool.hook("execute.before", e)` — `e.tool`, `e.sessionID`, `e.id` (call id), mutable `e.input`.
  - `ctx.tool.hook("execute.after", e)` — `e.status: "completed"` with `e.result` (`Tool.Result`), or `"error"` with `e.error` (`Tool.Error`). **V2 delivers thrown-tool failures here**; V1 needed the `message.part.updated` event.
  - `ctx.session.hook("context", e)` — `e.system: SystemPart[]` (push `{type:"text", text}`), `e.messages`, `e.tools`.
  - `ctx.session.hook("compaction", e)` — same request shape, runs for checkpoint summaries.
  - `ctx.session.hook("experimental.idle", e)` — `{sessionID, background[]}`; runs before the session goes idle; input admitted inside it (e.g. `ctx.session.synthetic`) continues the same execution.
  - `ctx.event.subscribe({types, signal})` — async iterable; event names include `session.created`, `session.deleted`, `session.idle`, `session.compaction.ended`.
  - `ctx.tool.transform(editor => editor.add({name, description, input: <JSON Schema>, execute: async (input, context) => ({content})}))`.
  - `ctx.session.context({sessionID})` replaces `client.session.messages`; `ctx.session.list` replaces `client.session.list`. There is no `client.app.log` — log to `plugin.debug.log` (`logToFile`); model-visible text goes through the `context` hook.
- **Spike verdict (Task 1, `docs/plans/2026-12-15-opencode-2-support-spike.md`, fixtures `src/opencode/__fixtures__/v2/`) — overrides anything above that disagrees:**
  - F5e: V2 tool names/args differ — `shell` (not `bash`), `subagent` (not `task`), file tools take **`path`** (not `filePath`). The V2 adapter normalizes to the V1 vocabulary (`shell→bash`, `path→filePath`) **before** calling the engine, so engine code and its `*_TOOLS` lists stay V1-named.
  - F5a/F5b: throw in `execute.before` blocks (model sees message; `execute.after` not called). Throw in `execute.after` **discards the result** of a call that already ran → the V2 adapter never throws from `execute.after`; it appends the block text to `e.result` content instead.
  - F5d: shell exit code = `result.metadata.exit` (also `result.output.exitCode`); non-zero exit is `completed`. Background shell completion never reaches `execute.after`.
  - F6: **no `session.idle` event**; turn end = `session.execution.succeeded|failed` `{sessionID}`. `session.created.data` = `{sessionID, projectID, location, subpath, slug, title, version, parentID?, agent?}`.
  - F4/F2: event stream is **server-wide** (other locations' events arrive; `session.deleted`/`session.execution.*` carry no location) → filter by sessions this instance owns. `setup` runs once per location; `process.cwd()` is the server's launch dir — always use `ctx.location.directory`.
  - F7: `experimental.idle` fires for subagent sessions too (no parent id in payload — use `session.created.parentID` / `ctx.session.get`); `synthetic` continues the execution and the hook re-fires after each nudged turn.
  - F8: auto-compaction continues the turn by itself — V2 needs autocontinue only for **context injection**, never for resuming.
  - F9: `ctx.session.context` returns `{type:"user"|"assistant", model:{id,providerID}, tokens}` — the V2 host maps it to `SessionMessage` (`type→role`, `model.id→modelID`).
  - F12: MCP tools are behind **Code Mode** (`sentinal (49 tools, none shown)`), which breaks skills that call `sentinal_*` directly → the V2 adapter sets `codemode: false` on the `sentinal` MCP server via `ctx.mcp.transform` (documented per-server field), leaving the shared V1-shaped config untouched.
  - F3: `ctx.plugin.list()` is `[]` during `setup`.
- **Plugin loading (docs, verified by Task 1):** V2 skips a configured single-file plugin path with a warning and auto-discovers direct `.ts`/`.js` files and immediate plugin **directories** under `~/.config/opencode/plugins/`; a directory without `package.json` exports loads `server` else `index` (`.ts|.tsx|.js`). V1's loader globs `{plugin,plugins}/*.{ts,js}` (`.mjs` excluded — `src/cli/commands/install-shared.ts:44`), so a `plugins/sentinal/` directory is invisible to V1.
- **Export-surface rule:** V1 invokes every function export of a plugin module as a factory (`src/opencode/plugin-exports.test.ts`). The V2 bundle must export **only** `default` (the plugin object); the V1 bundle keeps exactly `SentinalPlugin` + `default` (same reference).
- **Version bake:** `scripts/build-opencode.mjs` bakes `__SENTINAL_VERSION__`; `release-build.mjs` fails unless every shipped copy carries it (`verifyBakedVersion`). The V2 bundle must go through the same verification.
- **Gotchas:**
  - `bun build` does not type-check; always run the plugin type-check script on both adapters.
  - The embedded-asset purity guard (`src/cli/target-assets.test.ts:280`) reads `src/cli/embedded-assets.ts`; re-run `bun run embed-assets` before trusting it.
  - V2 `external_directory` defaults to **allow** (V1: ask). V2 permission action `bash` → `shell`, `task` → `subagent`, `write`/`patch` → `edit`.
  - OpenCode 1 and 2 cannot be installed side by side via the package manager; E2E installs `@opencode/cli@2.5.1` into a temp npm prefix inside the sandbox (`tests/e2e/harness/sandbox.ts`) and never touches the real `~/.opencode`.

## Runtime Environment

- No long-running service of Sentinal's own is started by this plan beyond the existing sidecar (`sentinal sidecar start`). E2E uses the sandbox harness (`tests/e2e/harness/sandbox.ts`), which isolates HOME/XDG and kills leaked processes.

## Assumptions

- V2 still loads plugin directories from `~/.config/opencode/plugins/` and only warns on a configured single-file path — supported by the V2 plugins docs ("Configured local paths must be directories. A path to a single file is skipped."); verified by Task 1 — Tasks 7, 8, 10 depend on this.
- V2 does not auto-load `plugins/sentinal.mjs` (docs say direct `.ts`/`.js` files) — Task 1 verifies; if it does, Task 7 makes the V1 bundle inert under V2 (detect V2 call shape and return `{}`) — Tasks 7, 8.
- Throwing from a V2 `execute.before` hook blocks the tool and surfaces the message to the model (docs migration example) — Task 1 verifies — Tasks 3, 6.
- A plain object `{id, setup}` is accepted (identity `Plugin.define`, `dist/promise/plugin.js`) — Task 6.
- V1 normalization keeps the shipped V1-shape `opencode.json` working on V2 ("V2 normalizes supported V1 and native V2 fields in memory") — Tasks 8, 10.
- The V2 server process can spawn `sentinal` (`node:child_process`) and reach the sidecar Unix socket — Task 1 verifies — Task 6.

## Testing Strategy

- **Unit (bun:test):** every new engine module has a companion `*.test.ts` driven by a fake `EngineHost` and a fake sidecar (pattern: `targets/opencode/plugins/sentinal.test.ts` mock context; `buildForTest` for sidecar clients). The V2 adapter is tested with a fake `ctx` that records hook registrations and lets tests fire them.
- **Regression:** `targets/opencode/plugins/sentinal.test.ts` (V1) must pass with at most import-path changes — it is the safety net for the engine extraction.
- **Artifact guards:** `src/cli/target-assets.test.ts` and `src/opencode/plugin-exports.test.ts` extended to the V2 bundle.
- **E2E (opt-in, `tests/e2e/*.e2e.ts`):** real `@opencode/cli@2.5.1` + fake OpenAI-compatible model in the sandbox (`sentinal-e2e-harness` skill).
- **Manual:** run OpenCode 2 locally once after install; `check-versions.sh` reports both plugin artifacts.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| ---- | ---------- | ------ | ---------- |
| OpenCode 2.x minors change the plugin API (2.2 renamed `ctx.catalog`) | High | High | Type-only pin of `@opencode/plugin` (exact `2.5.1`); every `ctx` access in the V2 adapter is feature-checked and logged, never thrown into setup; E2E takes the OpenCode version as a parameter. |
| Engine extraction regresses V1 behaviour | Medium | High | V1 test file unchanged as the oracle; extraction tasks move code verbatim first, refactor after green. |
| Enforcing stop-guard loops forever | Medium | High | At most 3 nudges per (session, plan, status, progress) fingerprint, then a notification; never while `background` work is listed, never in a subagent session. |
| V2 bundle pulls `@opencode/*` or `bun:sqlite` at runtime | Medium | High | `import type` only; purity guard extended to the V2 asset with `@opencode/` in its forbidden list. |
| Both bundles load under V2 (double hooks) | Low | Medium | Task 1 verifies; V1 bundle returns `{}` when invoked by a V2 host. |
| Per-location instances multiply sidecar sessions/dashboard spawns | Medium | Medium | Engine creates sidecar sessions from real session ids only on V2 (no eager placeholder); `autoStartProcess` already pid-guards. |

## Pre-Mortem

_Assume this plan failed. Most likely internal reasons:_

1. **V2 hook semantics differ from the docs** (Tasks 3, 6) — e.g. a throw in `execute.after` does not block, or `execute.before` swallows throws → Trigger: Task 1 verdict shows the TDD-guard probe edit succeeded, or the model never saw the message.
2. **The engine abstraction leaks V1 shapes** (Task 2) — V2 adapter has to fake V1 `output` objects to call it → Trigger: any engine signature taking `{args}`/`{output, metadata}` V1 objects instead of normalized `ToolCall`/`ToolResult` types.
3. **Per-session state is wrong in V1** (Task 5) — eager-id replacement leaves state keyed on the placeholder → Trigger: V1 test for `session.updated` adoption or notification digest per session fails after extraction.

## Execution Waves

**Wave 1** — foundations (parallel): Task 1 (spike, writes only docs/fixtures) and Task 2 (engine state/host/lifecycle in new files) share no files.
**Wave 2** — engine pipelines + Orca (parallel): Tasks 3 and 4 create disjoint engine modules on Task 2's state; Task 9 (Orca) needs only Task 1's captures.
**Wave 3** — composition: Task 5 composes `engine.ts` from Tasks 2–4 and rewrites the V1 adapter on it.
**Wave 4** — V2 adapter: Task 6 needs the composed engine (5) and the spike verdict (1).
**Wave 5** — artifacts: Task 7 builds/embeds/guards the V2 bundle produced from Task 6's entry.
**Wave 6** — install: Task 8 needs the embedded V2 asset from Task 7.
**Wave 7** — verification + docs (parallel): Task 10 (E2E) and Task 11 (docs/scripts) touch disjoint files.

## Goal Verification

### Truths

1. `targets/opencode/plugins/sentinal-v2.ts` default-exports an object with `id: "sentinal"` and a `setup` function (grep `id: "sentinal"` and `setup`).
2. The built V2 bundle (`targets/opencode/dist/sentinal-v2/index.js`) has exactly one export, `default`, and contains no `from "bun:sqlite"`, `memory/store` or `from "@opencode/` (guard test in `src/cli/target-assets.test.ts`).
3. `sentinal install --opencode` (binary mode) writes both `~/.config/opencode/plugins/sentinal.mjs` and `~/.config/opencode/plugins/sentinal/index.js`; `uninstall` removes both (tests in `src/cli/commands/install*.test.ts` / `uninstall.test.ts`).
4. In the V2 E2E (`tests/e2e/opencode-v2.e2e.ts`), with an active spec, an edit of a guarded implementation file without a RED test is rejected with `[Sentinal TDD Guard]`, and `ctx.plugin.list` reports a plugin with id `sentinal`.
5. In the V2 E2E, a session idling with an IN_PROGRESS plan it owns receives a synthetic nudge containing `[Sentinal]` and the fake model receives a follow-up request (the session continued); with a model that ignores it, nudges stop after 3.
6. `targets/opencode/plugins/sentinal.test.ts` passes, and `sentinal.ts` no longer contains `async function sidecarTddGuard` (logic lives in `src/opencode/engine/`).
7. `shippedPluginPaths()` returns the V2 bundle path (unit test), so `verifyBakedVersion` in `release-build.mjs` and `pre-release.mjs` fails when the V2 bundle lacks the release version.
8. `sentinal doctor` prints the detected OpenCode major and, for each plugin artifact, `installed`/`missing` and its baked version.

### Artifacts

| Artifact | Provides | Exports |
| -------- | -------- | ------- |
| `docs/plans/2026-12-15-opencode-2-support-spike.md` | V2 behaviour verdict | — |
| `src/opencode/engine/host.ts` | Host-neutral types | `EngineHost`, `ToolCall`, `ToolResult`, `ToolFailure` |
| `src/opencode/engine/state.ts` | Per-session registry | `SessionRegistry`, `SessionState` |
| `src/opencode/engine/lifecycle.ts` | Session create/adopt/delete | `onSessionCreated`, `onSessionAdopted`, `onSessionDeleted` |
| `src/opencode/engine/tool-before.ts` / `tool-after.ts` / `tool-failure.ts` | Tool pipeline | `beforeTool`, `afterTool`, `captureToolFailure` |
| `src/opencode/engine/context.ts` / `compaction.ts` / `idle.ts` | Model context, compaction, stop-guard | `systemBlocks`, `compactionContext`, `autocontinue`, `idleDecision` |
| `src/opencode/engine/engine.ts` | Composition | `createSentinalEngine` |
| `targets/opencode/plugins/sentinal.ts` | V1 adapter | `SentinalPlugin`, `default` |
| `targets/opencode/plugins/sentinal-v2.ts` | V2 adapter | `default` (`{id, setup}`) |
| `src/cli/commands/opencode-version.ts` | Version detection | `detectOpenCodeMajor` |
| `src/cli/commands/doctor.ts` | User-facing install check | `sentinal doctor` |
| `tests/e2e/opencode-v2.e2e.ts` | Real-binary V2 check | — |

### Key Links

| From | To | Via | Pattern |
| ---- | -- | --- | ------- |
| `targets/opencode/plugins/sentinal.ts` | engine | V1 adapter | `createSentinalEngine` |
| `targets/opencode/plugins/sentinal-v2.ts` | engine | V2 adapter | `createSentinalEngine` |
| `targets/opencode/plugins/sentinal-v2.ts` | OpenCode V2 | tool hook | `tool\.hook\("execute\.before"` |
| `targets/opencode/plugins/sentinal-v2.ts` | OpenCode V2 | idle hook | `experimental\.idle` |
| `scripts/build-opencode.mjs` | V2 entry | bundle | `sentinal-v2` |
| `scripts/embed-assets.mjs` | V2 bundle | embedded asset | `EMBEDDED_OPENCODE_PLUGIN_V2` |
| `src/cli/commands/install-opencode.ts` | embedded V2 asset | install | `EMBEDDED_OPENCODE_PLUGIN_V2` |

## Progress Tracking

- [x] Task 1: Spike OpenCode 2.5.1 behaviour in an isolated sandbox (Wave 1)
- [x] Task 2: Engine foundations — host types, per-session registry, lifecycle (Wave 1)
- [x] Task 3: Engine tool pipeline — before/after/failure (Wave 2)
- [x] Task 4: Engine context, compaction and idle decisions (Wave 2)
- [x] Task 9: Orca workers on OpenCode 2 (Wave 2)
- [x] Task 5: Compose the engine and rebuild the V1 adapter on it (Wave 3)
- [x] Task 6: Native V2 plugin adapter with enforcing stop-guard (Wave 4)
- [x] Task 7: V2 bundle — build, embed, release verification, guards (Wave 5)
- [x] Task 8: Installer, uninstaller, version detection and `sentinal doctor` (Wave 6)
- [x] Task 10: Isolated E2E against @opencode/cli@2.5.1 (Wave 7)
- [x] Task 11: Docs, rules, skills and check-versions.sh (Wave 7)

**Total Tasks:** 11 | **Completed:** 11 | **Remaining:** 0

## Implementation Tasks

### Task 1: Spike OpenCode 2.5.1 behaviour in an isolated sandbox

**Objective:** Replace every assumption above with observed behaviour on a real OpenCode 2.5.1, without touching the user's real OpenCode 1 install, and capture fixtures the later tasks test against.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `docs/plans/2026-12-15-opencode-2-support-spike.md` (verdict table)
- Create: `src/opencode/__fixtures__/v2/` (captured event payloads, tool-hook events, `session.context` messages, TUI home-screen tail)
- Create (throwaway, not committed): probe plugin under the sandbox's `~/.config/opencode/plugins/probe/index.js`

**Key Decisions / Notes:**

- Install with `npm install --prefix <tmp>/oc2 @opencode/cli@2.5.1`; run under `env -i` with temp `HOME`/`XDG_*` (pattern: `sentinal-e2e-harness` skill §1.1, memory #1683). Use a local fake OpenAI-compatible provider returning scripted tool calls; configure it in V2-native `providers` in the **sandbox** config.
- The probe plugin logs to a JSONL file: every `ctx.event.subscribe()` event (type + properties), every `execute.before/after` event, `context`/`compaction`/`experimental.idle` hook payloads, `ctx.app.version`, `process.versions` (Bun vs Node), `process.cwd()`, how many times `setup` runs (per location? per session?).
- The probe is installed in **exactly the layout Task 8 ships**: `plugins/sentinal/index.js` + `plugins/sentinal/package.json` containing `{"type":"module"}` with a `name` but **no** `exports` (plus a second run without `package.json`), next to a copy of the current V1 `plugins/sentinal.mjs` and the shipped V1-shape `opencode.json` from `targets/opencode/opencode.json`.
- Verify, each as a row in the verdict (✅/❌ + evidence):
  1. `plugins/sentinal/index.js` auto-discovered **with that `package.json` present** (and the plugin id reported by `ctx.plugin.list` is `sentinal`); `plugins/sentinal.mjs` NOT loaded; the V1 `plugin: ["./plugins/sentinal.mjs"]` entry only warns; the shipped V1-shape config loads without errors.
  2. Throw in `execute.before` blocks the tool and the model sees the message; throw in `execute.after` (completed) — what happens.
  3. A thrown tool (edit mismatch) reaches `execute.after` with `status: "error"`; a non-zero shell exit: where is the exit code (`result.metadata`?).
  4. `context` hook `system.push({type:"text"})` reaches the model request (inspect at the fake provider).
  5. `compaction` hook payload; `session.compaction.ended` event; whether the agent continues after auto-compaction.
  6. `experimental.idle` + `ctx.session.synthetic` continues the session (the fake model receives a new request containing the synthetic text); `background` contents while a background shell runs; whether the hook fires again when the model ends its turn after the nudge.
  7. Shape of `session.created` (where is the session id; parent id for subagents), `session.deleted`, `session.idle` events.
  8. `ctx.session.context` message/token-usage shape vs `src/sessions/token-usage.ts` `SessionMessage`.
  9. `ctx.session.list` fields usable for liveness (`src/opencode/session-liveness.ts`).
  10. MCP local server cwd and env (the `sentinal mcp-server` process); sidecar Unix socket reachable from the plugin.
  11. TUI home-screen text (`orca terminal read` or `script`-captured tail) and whether `OPENCODE_CONFIG_CONTENT` with V1 `permission.edit` relative-path denies is honoured.
- Stop after the verdict; no product code in this task.

**Definition of Done:**

- [ ] Verdict file lists all 11 items with ✅/❌ and the captured evidence path
- [ ] Fixtures committed under `src/opencode/__fixtures__/v2/` with secrets/capabilities redacted
- [ ] `real-escape` check: real `~/.config/opencode`, `~/.opencode` and `~/.sentinal` unchanged (hash before/after)
- [ ] Any ❌ that contradicts an Assumption is reflected by editing the affected tasks in this plan before Wave 2 starts

**Verify:**

- `ls src/opencode/__fixtures__/v2/ && rg -c "✅|❌" docs/plans/2026-12-15-opencode-2-support-spike.md`

### Task 2: Engine foundations — host types, per-session registry, lifecycle

**Objective:** Create the host-neutral types, the per-session state registry and the session lifecycle handlers that both adapters will share.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/opencode/engine/host.ts` — `EngineHost` (`log(level, msg)`, `sessionMessages(id)`, `listSessions()` optional, `notifyModel?`), normalized `ToolCall {tool, sessionID, callID, args}`, `ToolResult {tool, sessionID, args, output, metadata, exitCode?}`, `ToolFailure {tool, sessionID, partID, error, input, interrupted}`
- Create: `src/opencode/engine/state.ts` — `SessionRegistry` (bounded LRU of `SessionState`: `eventBuffer`, `notificationDigest`, `toolCallCount`, `seenFailureParts`, `touchedProjects`, `foreignContext`, `nudgedFingerprint`)
- Create: `src/opencode/engine/lifecycle.ts` — `onSessionCreated`, `onSessionAdopted` (eager→real id), `onSessionDeleted` (moved from `sentinal.ts:1327-1558`)
- Create: `src/opencode/engine/helpers.ts` + `helpers.test.ts` (moved from `targets/opencode/plugins/sentinal-helpers.ts` / `sentinal-helpers.test.ts`)
- Modify: `targets/opencode/plugins/sentinal-helpers.ts` (re-export only), `targets/opencode/plugins/sentinal-helpers.test.ts` (deleted — moved)
- Test: `src/opencode/engine/state.test.ts`, `src/opencode/engine/lifecycle.test.ts`

**Key Decisions / Notes:**

- Types must not mention V1 or V2 objects (Pre-Mortem 2). No imports reaching `src/memory/store.ts`.
- **Helpers decision (settled here, before the parallel Wave 2):** move `targets/opencode/plugins/sentinal-helpers.ts` and its test to `src/opencode/engine/helpers.ts` / `helpers.test.ts` (verbatim), and leave `targets/opencode/plugins/sentinal-helpers.ts` as a one-line re-export (`export * from "../../../src/opencode/engine/helpers.js"`) so existing imports and `spyOn` targets in `sentinal.test.ts` keep resolving to the same module object. Tasks 3 and 4 import from `./helpers.js` only.
- `touchedProjects`/`foreignContext` become per-session (V1 had them per instance; with one session per V1 instance the behaviour is identical).
- Lifecycle functions take `(deps: {sidecar, host, roots, registry}, info)`; the eager placeholder logic stays V1-only and is expressed as `onSessionAdopted(previousId, realId)`.
- Move code verbatim first, then adapt signatures.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] Registry evicts beyond its bound and never evicts the most recently touched session (test)
- [ ] `onSessionDeleted` calls `disposePlugin` with the deleted session's id only (test)
- [ ] `rg -n "bun:sqlite|memory/store" src/opencode/engine/` returns nothing

**Verify:**

- `bun test src/opencode/engine/`

### Task 3: Engine tool pipeline — before/after/failure

**Objective:** Move the TDD guard, foreign-rules noting, redirect hints, pre-edit guide, quality checks, TDD tracker, memory capture, failure capture and context monitoring into engine functions over normalized tool types.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/opencode/engine/tool-before.ts` — `beforeTool(deps, call): Promise<{block?: string; hints: string[]}>` (from `sentinal.ts:307-337`, `:747-810`)
- Create: `src/opencode/engine/tool-after.ts` — `afterTool(deps, result): Promise<{block?: string}>` sync quality phase + fire-and-forget async phase (from `:354-426`, `:812-1109`)
- Create: `src/opencode/engine/tool-failure.ts` — `captureToolFailure(deps, failure)` (from `:438-626`), de-duplicated by part/call id
- Test: `src/opencode/engine/tool-before.test.ts`, `tool-after.test.ts`, `tool-failure.test.ts`

**Key Decisions / Notes:**

- Return a `block` message instead of throwing; adapters decide how to block (V1: throw in both hooks, as today; V2: throw in `before`, append to the result in `after` — spike F5a/F5b).
- Engine works in V1 vocabulary (`bash`, `filePath`); V2 normalization is the adapter's job (spike F5e). Keep `"shell"` in `BASH_TOOLS` anyway (already present).
- Helpers come from `./helpers.js` (moved by Task 2). Task 2's API: `EngineHost`, `ToolCall`, `ToolResult`, `ToolFailure`, `debugLog`, `errorMessage` (`host.ts`); `SessionRegistry`, `SessionState`, `rememberFailurePart`, `InstanceState` (`state.ts`); `LifecycleDeps` shape `{sidecar, host, roots, registry, instance}` (`lifecycle.ts`) — reuse the same deps shape.
- Hints that V1 sent to `client.app.log` go to `host.log` **and** `state.foreignContext.queueHint` (model-visible next turn), as today.
- The exit code is read by the adapter into `ToolResult.exitCode`; the engine no longer probes `metadata.exit|exitCode|exit_code` itself.
- Context monitoring uses `host.sessionMessages(id)`; skip when the host returns `null`.
- Keep the error→fix ordering rule (`sentinal.ts:1042-1047`): failure payload sent after `eventBuffer.push`.
- Each file < 400 lines.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] TDD guard returns a block for a guarded impl file in IDLE with an active spec, none when RED_CONFIRMED (test)
- [ ] A 600+ line TS file yields `block`; NestJS error yields `block` (test)
- [ ] Bash exit 1 produces one `auto-capture-failure` observation; a user permission rejection produces none (test)

**Verify:**

- `bun test src/opencode/engine/tool-*.test.ts`

### Task 4: Engine context, compaction and idle decisions

**Objective:** Move per-turn model context, compaction context, autocontinue and the stop decision into engine functions.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/opencode/engine/context.ts` — `systemBlocks(deps, sessionID): Promise<string[]>` (notifications digest, foreign rules, active plan line, model routing — from `sentinal.ts:1224-1307`)
- Create: `src/opencode/engine/compaction.ts` — `compactionContext(deps, sessionID): Promise<string[]>` incl. `compact-state.json` write (from `:1111-1222`)
- Create: `src/opencode/engine/idle.ts` — `autocontinue(deps, sessionID)` (wraps `handleCompactionAutocontinue`), `idleDecision(deps, sessionID, {livenessProbe, background}): Promise<{block: boolean; reason?: string; fingerprint?: string}>` (from `:1560-1637`)
- Test: `src/opencode/engine/context.test.ts`, `compaction.test.ts`, `idle.test.ts`

**Key Decisions / Notes:**

- `compact-state.json` is written to the workspace root (`roots.root`), never identity (project rules).
- Use Task 2's deps shape (`LifecycleDeps`: `{sidecar, host, roots, registry, instance}`) and helpers from `./helpers.js`. `SessionState.nudge` (`{fingerprint, count}`) and `isSubagent` already exist for the V2 stop-guard; `idleDecision` stays pure (no nudging) — budget handling lives in the V2 adapter.
- `idleDecision` returns a `fingerprint` = `plan path | status | completed/total` so the V2 adapter can nudge once per state; it returns `block: false` when `background.length > 0` (mirrors commit `4046c73`, "let a session yield to its own background work").
- Keep the owner-lookup scoping guard (`sentinal.ts:1590-1606`) and its ⛔ comment verbatim.
- The duplicated spec-context formatting (`sentinal.ts:1165-1201`, note about `prompt-context.ts`) moves as-is.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] `systemBlocks` returns the notification digest on every call for the same session but marks read only once (test)
- [ ] `idleDecision` blocks for an owned IN_PROGRESS plan, not for another live session's plan, not while `background` is non-empty (tests)

**Verify:**

- `bun test src/opencode/engine/context.test.ts src/opencode/engine/compaction.test.ts src/opencode/engine/idle.test.ts`

### Task 9: Orca workers on OpenCode 2

**Objective:** Pre-warmed starts and stall detection recognise the OpenCode 2 TUI, and worker directory access works under V2 permission semantics.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify (tests only): `src/orca/stall-terminal.test.ts` — spike F13: the V2 home screen already matches both existing patterns, so **no signature change**; add a regression test from `src/opencode/__fixtures__/v2/tui-home.json`
- Modify: `src/orca/worker-access.ts` — spike F13: V2 matches edit resources against the **absolute realpath**, so a V1 relative deny (`"../dir/*"`) does not stop an edit there. Emit **both** the existing relative denies (V1) and absolute realpath denies (`"<realpath>/*"`) in the same `permission.edit` map (V1 never matches an absolute pattern against its relative path, so the extra rules are inert on V1)
- Create: `src/orca/__fixtures__/terminal-read-home-v2.json` (copied from the spike fixture into the `worker-read`/`terminal read` shape the tests use)
- Test: `src/orca/stall-terminal.test.ts`, `src/orca/worker-access.test.ts`

**Key Decisions / Notes:**

- V2 allows `external_directory` by default, so the allow-list half is harmless but redundant; the read-only `edit` denies are what matter.
- Never key on wording that a normal agent reply could print (existing rule in `sentinal-mcp-servers.md`, "Only OpenCode's home-screen signature was verified live").
- If Task 1 could not capture the V2 home screen, mark this task's signature part blocked and ask the user rather than guessing.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] `showsHomeScreen` is true for the V2 fixture and false for a V2 tail that merely quotes the placeholder (test)
- [ ] Worker launch config denies edits of the coordinator checkout under the V2 fixture semantics (test)

**Verify:**

- `bun test src/orca/stall-terminal.test.ts src/orca/worker-access.test.ts`

### Task 5: Compose the engine and rebuild the V1 adapter on it

**Objective:** `createSentinalEngine` wires init (sidecar connect, queue drain, dashboard ensure, memory toggle) and the Task 2–4 modules; `sentinal.ts` becomes a thin V1 adapter with unchanged behaviour.
**Dependencies:** Tasks 2, 3, 4
**Wave:** 3

**Files:**

- Create: `src/opencode/engine/engine.ts` — `createSentinalEngine({directory, worktree, host, sessionMode: "v1-eager" | "v2-real"})` (init from `sentinal.ts:528-744`)
- Create: `src/opencode/engine/index.ts`
- Modify: `targets/opencode/plugins/sentinal.ts` — V1 adapter: map each V1 hook to the engine; `client.app.log` → `host.log`; throws on `block`; keeps `experimental_workspace` registration and the `message.part.updated` failure path
- Modify (imports only, if needed): `targets/opencode/plugins/sentinal.test.ts`
- Test: `src/opencode/engine/engine.test.ts`

**Key Decisions / Notes:**

- `sessionMode: "v1-eager"` keeps the eager `opencode-<ts>` session; `"v2-real"` creates sidecar sessions only from real ids (Risk: per-location instances).
- Exports of `sentinal.ts` stay exactly `SentinalPlugin` + `default` (`src/opencode/plugin-exports.test.ts`).
- Run the plugin type-check script — the root tsconfig cannot see this file.
- **Keep the oracle honest:** before touching `sentinal.ts`, list every `spyOn(<module>, …)` in `targets/opencode/plugins/sentinal.test.ts` and record which module object each targets. After the rewrite, each spy must still sit on the module the engine actually calls (ESM live bindings: a spy on `sentinal-helpers` only intercepts if the engine imports the same module object — hence Task 2's re-export). A spy whose target moved is retargeted, never deleted, and every such test also asserts the spy was called (`toHaveBeenCalled`) so a silently-bypassed spy fails instead of passing.

**Definition of Done:**

- [ ] `bun test targets/opencode/plugins/` passes; assertions unchanged except spy retargets, each listed in the commit message
- [ ] Every test that installs a `spyOn` asserts the spy was called at least once
- [ ] `rg -n "async function sidecarTddGuard|function failureInputFromPart" targets/opencode/plugins/sentinal.ts` returns nothing
- [ ] `.sentinal/skills/sentinal-opencode-api-source/scripts/typecheck-plugin.sh` clean
- [ ] `bun run build:opencode && bun run embed-assets && bun test src/cli/target-assets.test.ts src/opencode/plugin-exports.test.ts` pass

**Verify:**

- `bun test src/opencode/engine/ targets/opencode/plugins/`

### Task 6: Native V2 plugin adapter with enforcing stop-guard

**Objective:** A V2 plugin (`{id: "sentinal", setup}`) that registers Sentinal's behaviour through V2 hooks, transforms and events on the shared engine.
**Dependencies:** Tasks 1, 5
**Wave:** 4

**Files:**

- Create: `targets/opencode/plugins/sentinal-v2.ts` — default export only
- Create: `src/opencode/v2/host.ts` — `EngineHost` over `ctx` (`ctx.session.context`, `ctx.session.list`, file log)
- Create: `src/opencode/v2/register.ts` — hook/event/tool registration (kept out of the target file so it is unit-testable and under length limits)
- Create: `src/opencode/v2/types.ts` — `import type` re-exports from `@opencode/plugin` (devDependency, exact `2.5.1`)
- Modify: `package.json` (devDependency `@opencode/plugin@2.5.1`)
- Test: `src/opencode/v2/register.test.ts`, `targets/opencode/plugins/sentinal-v2.test.ts` (load smoke with a fake `ctx`)

**Key Decisions / Notes:**

- Mapping (spike-corrected): normalize every tool event first (`shell→bash`, `subagent→task`, `path→filePath`; F5e). `tool.hook("execute.before")` → `beforeTool` (block → **throw**, F5a); `tool.hook("execute.after")` → `completed`: `afterTool` with `exitCode = result.metadata.exit` (F5d) and a block **appended to `e.result` content, never thrown** (F5b); `error`: `captureToolFailure` keyed by call id `e.id`. `session.hook("context")` → push `systemBlocks` as `{type:"text"}`; `session.hook("compaction")` → append `compactionContext` to `system`; `event.subscribe({types:["session.created","session.deleted","session.compaction.ended"]})` → lifecycle (`session.created` only when `data.location.directory` is this instance's location, recording `parentID` → `isSubagent`; `session.deleted` only for owned sessions — F4) + on `compaction.ended`, queue `autocontinue`'s context for the next `context` hook (V2 resumes by itself — F8); `tool.transform` → `sentinal_tdd_status` with a JSON Schema converted from `createTddStatusTool`.
- **Code Mode (F12):** `ctx.mcp.transform(e => e.update("sentinal", c => { c.codemode = false }))` so the `/spec` skills' direct `sentinal_*` calls keep working; a missing server is ignored; failure is logged, never thrown.
- `EngineHost.sessionMessages` maps `ctx.session.context` to `SessionMessage` (F9); `listSessions` maps `ctx.session.list` (`time.updated`, `parentID`).
- Use `ctx.location.directory` for roots — never `process.cwd()` (F2).
- **Enforcing stop-guard:** `session.hook("experimental.idle")` → `idleDecision`; when `block`, call `ctx.session.synthetic({sessionID, text: "[Sentinal] " + reason})`. Budget: up to **3 nudges per fingerprint** (fingerprint = plan path | status | completed/total, so any progress resets it), with escalating wording (1: resume directive; 2: "the plan is still IN_PROGRESS — continue or run /pause"; 3: final notice that Sentinal will stop nudging). After the budget the session is allowed to idle and a `warning` notification is raised via the sidecar (`spec_notify`-style, `source: "stop-guard"`). Never for subagent sessions (`isSubagent` from `session.created.parentID`; fall back to `ctx.session.get` when the session was not seen — F7) or while `background` is non-empty. This is "enforcing" in the V2 sense — the session continues instead of idling — but bounded, so an unresponsive model cannot loop forever. V1 stays advisory (log only).
- `setup` must never throw: wrap each registration, log failures, continue (a feature-check per `ctx` domain — Risk 1). Return a cleanup that aborts the event subscription and ends this instance's sessions via `disposePlugin`.
- `import type` only from `@opencode/plugin`; no runtime `@opencode/*` import.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors; plugin type-check clean for `sentinal-v2.ts`
- [ ] With a fake `ctx`, firing `execute.before` for a guarded file in IDLE (active spec) rejects with `[Sentinal TDD Guard]` (test)
- [ ] `experimental.idle` nudges at most 3 times for one fingerprint, resets on progress, and raises one notification when the budget is spent (test)
- [ ] `setup` resolves even when `ctx.session.hook` throws (test)

**Verify:**

- `bun test src/opencode/v2/ targets/opencode/plugins/sentinal-v2.test.ts`

### Task 7: V2 bundle — build, embed, release verification, guards

**Objective:** Build `targets/opencode/dist/sentinal-v2/index.js` (+ `package.json`), embed it, verify its baked version on release, and extend the purity/export guards to it.
**Dependencies:** Task 6
**Wave:** 5

**Files:**

- Modify: `scripts/build-opencode.mjs` — build both entries (`ENTRY_V2`, `DEFAULT_OUTFILE_V2`) with the same externals and version define
- Modify: `scripts/embed-assets.mjs` — emit `EMBEDDED_OPENCODE_PLUGIN_V2`
- Modify: `scripts/build-opencode.mjs` `shippedPluginPaths()` (`:96`) — include the V2 bundle; this one list feeds `verifyBakedVersion` in both `scripts/release-build.mjs:65` and `scripts/pre-release.mjs:85`
- Modify: `scripts/release-build.mjs`, `scripts/pre-release.mjs`, `scripts/check-embed-assets.mjs` — only where they name the V1 bundle path explicitly
- Modify: `package.json` `deploy:opencode` — also `mkdir -p ~/.config/opencode/plugins/sentinal` and copy `index.js` + `package.json`
- Test: a `scripts/build-opencode.test.ts` (or existing test of `shippedPluginPaths`) asserting the V2 path is listed
- Modify: `src/cli/target-assets.test.ts` — V2 asset forbids `bun:sqlite|sqlite-vec|@xenova|zod|@opencode/` bare imports
- Modify: `src/opencode/plugin-exports.test.ts` — V2 asset exports exactly `["default"]` with `id === "sentinal"` and a `setup` function
- Modify: `src/cli/embedded-assets.ts` (regenerated)

**Key Decisions / Notes:**

- If Task 1 shows V2 also loads `sentinal.mjs`, add a V1-bundle guard here: `SentinalPlugin` returns `{}` when its input has `location` but no `directory` (V2 call shape) — with a test.
- Follow the `sentinal-parity-baselines` and logical-commit skills only if `targets/*/commands|skills|rules` change (they should not).

**Definition of Done:**

- [ ] `bun run build:opencode` produces both bundles; `bun run embed-assets` emits both constants
- [ ] `bun test src/cli/target-assets.test.ts src/opencode/plugin-exports.test.ts` pass
- [ ] `node scripts/check-embed-assets.mjs` passes on a clean checkout (CI path)

**Verify:**

- `bun run build:opencode && bun run embed-assets && bun test src/cli/target-assets.test.ts src/opencode/plugin-exports.test.ts`

### Task 8: Installer, uninstaller, OpenCode version detection and `sentinal doctor`

**Objective:** Install (binary **and** npm mode) writes both plugin artifacts; uninstall removes both; install and a new user-facing `sentinal doctor` report the detected OpenCode major and which plugin artifacts are installed at which version.
**Dependencies:** Task 7
**Wave:** 6

**Files:**

- Create: `src/cli/commands/opencode-version.ts` — `detectOpenCodeMajor(run = spawnSync)`: parses `opencode --version` → `1 | 2 | null`
- Create: `src/cli/commands/doctor.ts` — `sentinal doctor`: OpenCode major, `plugins/sentinal.mjs` and `plugins/sentinal/index.js` presence + baked version (reuse `readBakedVersion` logic — port the regex into `src/`, do not import from `scripts/`), sidecar `/health` version, and which artifact the detected major will load; exit 1 on a mismatch
- Modify: `src/cli/index.ts` (register `doctor`)
- Modify: `src/cli/commands/install-opencode.ts` — `installOpenCodePlugin` writes `plugins/sentinal/index.js` + `plugins/sentinal/package.json` (`{"name":"sentinal","type":"module"}`, no `exports` — the layout Task 1 verified) **in both modes** (the V2 bundle is self-contained, so npm mode also gets it from the embedded asset); report major
- Modify: `src/cli/commands/uninstall-opencode.ts` — remove the `plugins/sentinal/` directory (only when it contains Sentinal's files)
- Test: `src/cli/commands/opencode-version.test.ts`, `src/cli/commands/doctor.test.ts`, `src/cli/commands/install.test.ts`, `src/cli/commands/uninstall.test.ts`

**Key Decisions / Notes:**

- Always install both bundles regardless of the detected major, so `1 → 2` upgrades need no reinstall. `sentinal update --reinstall-plugins` goes through the installer (`src/cli/commands/update-reinstall.ts`), so it is covered.
- npm mode on V2: the V1 package entry (`@endpoint/sentinal/opencode-plugin`) stays for V1; V2 is served by the extracted `plugins/sentinal/` directory, so npm-mode users are not left without a plugin.
- Keep `buildPluginList` and the V1 `plugin` config entry exactly as is (⛔ comment at `install-shared.ts:44`). Do not write V2 `plugins` keys into the shared config — V1 may reject them.
- Uninstall refuses to delete a `plugins/sentinal/` directory with unexpected files (only `index.js`, `package.json`).

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] Sandbox install (`tests/e2e/harness/sandbox.spec-e2e.ts` pattern) shows both files; uninstall leaves neither
- [ ] `detectOpenCodeMajor` returns `2` for `2.5.1`, `1` for `1.19.6`, `null` when the binary is missing (test)
- [ ] `sentinal doctor` reports both artifacts and their versions, and exits 1 when the V2 artifact is missing on a V2 machine (test with injected runner/fs)

**Verify:**

- `bun test src/cli/commands/opencode-version.test.ts src/cli/commands/install.test.ts src/cli/commands/uninstall.test.ts`

### Task 10: Isolated E2E against @opencode/cli@2.5.1

**Objective:** Prove the installed V2 plugin loads and enforces in a real OpenCode 2 server, fully sandboxed.
**Dependencies:** Task 8
**Wave:** 7

**Files:**

- Create: `tests/e2e/opencode-v2.e2e.ts`
- Create: `tests/e2e/harness/opencode-v2.ts` — install `@opencode/cli@${OPENCODE_V2_VERSION ?? "2.5.1"}` into a sandbox npm prefix (cached across runs under the sandbox cache dir), start `opencode serve`, V2 HTTP client helpers, fake model provider (V2-native `providers` config written into the **sandbox** config only)
- Modify: `tests/e2e/harness/real-escape.ts` only if new real paths need hashing

**Key Decisions / Notes:**

- Skip (not fail) with a clear message when npm/network is unavailable, like existing real-binary layers.
- Spike harness notes (spike doc "Harness notes for Task 10"): put the fake provider in the **global** sandbox config (otherwise a location silently falls back to the hosted free model); use `opencode serve`; V2 HTTP: `POST /api/session`, `POST /api/session/:id/prompt`, `POST /api/experimental/session/:id/wait`, `GET /api/plugin` (query after setup — F3); the sidecar socket appears ~15 s after setup.
- Add a scenario: with `codemode: false` applied by the plugin, the fake model's request lists `sentinal_spec_status` as a direct tool (F12).
- Scenarios: plugin listed (`id sentinal`); TDD guard rejects an edit; `context` injection reaches the fake provider (`[Sentinal] Active plan:`); failing shell command produces an `auto-capture-failure` observation in the sandbox sidecar; idle nudge continues the session (fake model gets a follow-up request) and stops after 3 nudges against a model scripted to ignore it; `sentinal doctor` inside the sandbox reports major 2 and both artifacts.
- Use the `sentinal-bun-e2e-discovery` skill rules (`.e2e.ts` suffix, excluded from default `bun test`).

**Definition of Done:**

- [ ] `bun test tests/e2e/opencode-v2.e2e.ts` passes locally (or skips with reason when offline)
- [ ] Real-escape check passes (no writes to real `~/.config/opencode`, `~/.opencode`, `~/.sentinal`)
- [ ] Truths 4 and 5 demonstrated

**Verify:**

- `bun test ./tests/e2e/opencode-v2.e2e.ts`

### Task 11: Docs, rules, skills and check-versions.sh

**Objective:** Document V2 support and keep the live-smoke tooling accurate for both majors.
**Dependencies:** Task 8
**Wave:** 7

**Files:**

- Modify: `README.md` — OpenCode 2 support, two artifacts, V2 differences (no LSP, `external_directory` default allow, enforcing stop-guard, npm-mode limitation)
- Create: `.sentinal/rules/sentinal-opencode-v2.md` — engine/adapters map, V2 API facts with verdict links, per-location instances, gotchas
- Modify: `.sentinal/rules/sentinal-dual-target.md`, `.sentinal/rules/sentinal-hooks-development.md` — V2 mapping table rows
- Modify: `.claude/skills/sentinal-opencode-api-source/SKILL.md` (and its `.opencode` mirror if present) — V2 types source (`npm pack @opencode/plugin@<ver>`)
- Modify: `.opencode/skills/sentinal-live-smoke/scripts/check-versions.sh` (and `.sentinal/skills/...` copy if present) — check both `plugins/sentinal.mjs` and `plugins/sentinal/index.js`, print the `opencode --version` major

**Key Decisions / Notes:**

- `.sentinal/rules/` only — never `targets/*/rules/` (shipped user rules) or `targets/opencode/AGENTS.md`.
- Keep the MCP tool counts untouched (no new MCP tools).

**Definition of Done:**

- [ ] `rg -n "OpenCode 2" README.md .sentinal/rules/sentinal-opencode-v2.md` matches
- [ ] `check-versions.sh` reports both artifacts on a machine with both installed
- [ ] `bunx prettier --check` clean on touched markdown not in `.prettierignore`

**Verify:**

- `bash .opencode/skills/sentinal-live-smoke/scripts/check-versions.sh; bunx prettier --check README.md .sentinal/rules/sentinal-opencode-v2.md`

## Implementation Notes (deviations recorded during implementation)

- **Spike (Task 1) changed the design before Wave 2:** V2 tool/arg names (`shell`, `subagent`, `path`) are normalized in the adapter; `execute.after` blocks are appended to the result, never thrown; no `session.idle` event; server-wide event stream filtered by location ownership; Code Mode disabled for the `sentinal` MCP server via `ctx.mcp.transform`; Orca worker-access emits absolute realpath denies for V2. All recorded in the plan text above and in `docs/plans/2026-12-15-opencode-2-support-spike.md`.
- **Files outside task lists (all intentional):** `tsconfig.plugin.json` (moved helpers test; include `sentinal-v2.ts`), `bun.lock` (`@opencode/plugin@2.5.1` type-only devDependency), `src/cli/commands/uninstall.ts` (detect a V2-only install), `src/cli/commands/opencode-plugin-artifacts.ts` (shared artifact helper for install/uninstall/doctor), `src/opencode/v2/{stop-guard,events}.ts` (split out of `register.ts`), `targets/opencode/plugins/sentinal.test.ts` (only added `toHaveBeenCalled` oracle assertions — no behaviour assertions changed), `.sentinal/rules/{sentinal-mcp-servers,sentinal-project,sentinal-testing}.md`, `.sentinal/skills/{sentinal-live-smoke,sentinal-opencode-api-source}/**` (the plan's `.claude/`/`.opencode/` skill paths are symlinks to `.sentinal/skills`), `package.json` `e2e` script now includes `./tests/e2e/opencode-v2.e2e.ts`.
- **E2E invocation:** Bun only discovers `.e2e.ts` files when the path starts with `./` — use `bun test ./tests/e2e/opencode-v2.e2e.ts` (needs a fresh `bun run build:cli`).
- **Baked-version regex duplicated** in `scripts/build-opencode.mjs` and `src/cli/commands/opencode-plugin-artifacts.ts` — keep in sync (documented in `.sentinal/rules/sentinal-opencode-v2.md`).
- **Stop-guard cleanup on V2 unload** ends only the instance's own sessions (`notification: false`) and never stops the shared sidecar/dashboard (other locations may still use them).

## Verification (2026-12-15)

- spec-reviewer: 0 must_fix, 1 should_fix (fixed: `v2-real` engine never stops the shared sidecar/dashboard on session delete — `engine.ts` `SHARED_PROCESS_NOOP`, test in `engine.test.ts`), 3 suggestions (2 fixed: V2 `Permission denied:` errors are not captured as failures; every nudge names the reason. 1 not applicable: session hooks are location-scoped per spike F4, so `experimental.idle` only fires for this location's sessions).
- Gates: typecheck, typecheck:plugin, lint, format:check clean; `bun test` 5003 pass / 0 fail; `bun test ./tests/e2e/opencode-v2.e2e.ts` 7/7 against real `@opencode/cli@2.5.1` after the fixes.
- Truths 1–8 verified (4, 5, 8 by the E2E).
- Not verified: a live interactive OpenCode 2 TUI session on the developer machine (only `opencode serve` E2E + spike TUI capture); OpenCode 2.x versions other than 2.5.1; npm-mode install end to end (needs the private registry).
