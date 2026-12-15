# OpenCode 2 (V2 plugin API)

Sentinal supports OpenCode 2 as its **primary** OpenCode target; OpenCode 1 is deprecated but
supported from the same install. Plan: `docs/plans/2026-12-15-opencode-2-support.md`. Every API
fact below was verified against a real `@opencode/cli@2.5.1` in an isolated sandbox — the verdict
is `docs/plans/2026-12-15-opencode-2-support-spike.md` (finding IDs **F1–F13**), the redacted
evidence is `src/opencode/__fixtures__/v2/*.json`.

## Architecture map

```
src/opencode/engine/          # host-neutral logic, shared by BOTH plugins (bundled into both)
├── host.ts                   # EngineHost (log, messages, sessions, notifyModel), ToolCall/Result/Failure
├── state.ts                  # SessionRegistry (LRU, DEFAULT_MAX_SESSIONS = 64, :24), per-session state
├── engine.ts                 # createSentinalEngine({sessionMode: "v1-eager" | "v2-real"}) (:68, :174)
├── lifecycle.ts              # session created/adopted/deleted
├── tool-before.ts / tool-after.ts / tool-failure.ts   # TDD guard, checks, tracking, capture
├── context.ts / compaction.ts / idle.ts               # system blocks, compaction context, stop decision
├── helpers.ts                # roots, tddGuardLookup, … (targets/opencode/plugins/sentinal-helpers.ts re-exports it)
└── index.ts                  # public surface — nothing that reaches the SQLite store

src/opencode/v2/              # OpenCode 2 adapter internals
├── types.ts                  # structural V2Ctx / V2Plugin types (no runtime @opencode import)
├── host.ts                   # EngineHost over ctx (session.context → SessionMessage, synthetic)
├── normalize.ts              # shell→bash, subagent→task, path→filePath, exit code
├── register.ts               # hook/transform/event registration (mapping table below)
├── stop-guard.ts             # enforcing experimental.idle guard (NUDGE_BUDGET = 3, :26)
└── events.ts                 # server-wide event loop filtered by location ownership

targets/opencode/plugins/
├── sentinal.ts               # V1 adapter (~340 lines, sessionMode "v1-eager", :175-179)
└── sentinal-v2.ts            # V2 adapter: `export default { id: "sentinal", setup }` (:29)
```

**Bundles** (`scripts/build-opencode.mjs`, version a required argument):

| Entry            | Output                                                        | Embedded as                                        | Installed as                                                     |
| ---------------- | ------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- |
| `sentinal.ts`    | `targets/opencode/dist/sentinal.mjs`                          | `EMBEDDED_OPENCODE_PLUGIN`                         | `~/.config/opencode/plugins/sentinal.mjs` (binary mode)          |
| `sentinal-v2.ts` | `targets/opencode/dist/sentinal-v2/index.js` + `package.json` | `EMBEDDED_OPENCODE_PLUGIN_V2` / `_V2_PACKAGE_JSON` | `~/.config/opencode/plugins/sentinal/` (binary **and** npm mode) |

- `shippedPluginPaths()` (`scripts/build-opencode.mjs:139`) includes the V2 bundle, so
  `release-build.mjs` / `pre-release.mjs` verify its baked version too.
- The baked-version regex `BAKED_RE` is **duplicated** in `scripts/build-opencode.mjs:100` and
  `src/cli/commands/opencode-plugin-artifacts.ts:37`. Change both together.
- `bun run deploy:opencode` copies both artifacts.

**Install / uninstall / doctor** (`src/cli/commands/`):

- `opencode-plugin-artifacts.ts` — `writeOpenCodePluginArtifacts` (:56) writes both; npm mode writes
  only V2 (V1 loads the npm package by reference). `removeV2PluginDir` (:88) removes
  `plugins/sentinal/` **only** when it holds just `index.js` + `package.json` (else `refused`).
- `opencode-version.ts` — `detectOpenCodeVersion` / `majorOf` (1 | 2 | null).
- `doctor.ts` — `sentinal doctor`: binary, OpenCode version + major, both artifacts with baked
  versions, the artifact that major loads, sidecar version (`SidecarClient.connect()` only — never
  auto-start). Exit 1 when the detected major's artifact is missing / unbaked / mismatched.

## V2 hook mapping (`src/opencode/v2/register.ts`)

| V2 registration                              | Engine call / behaviour                                                  | Line |
| -------------------------------------------- | ------------------------------------------------------------------------ | ---- |
| `ctx.tool.hook("execute.before")`            | `beforeTool` on normalized input; a block is **thrown** (F5a)            | :103 |
| `ctx.tool.hook("execute.after")` `completed` | `afterTool` (exit code F5d); a block is **appended** to the result (F5b) | :124 |
| `ctx.tool.hook("execute.after")` `error`     | `captureToolFailure`, keyed by call id (F5c)                             | :124 |
| `ctx.session.hook("context")`                | `systemBlocks` + queued autocontinue context → `e.system.push`           | :164 |
| `ctx.session.hook("compaction")`             | `compactionContext`                                                      | :179 |
| `ctx.session.hook("experimental.idle")`      | `createStopGuard(…).onIdle` — enforcing (F7)                             | :193 |
| `ctx.tool.transform`                         | adds native `sentinal_tdd_status`                                        | :203 |
| `ctx.mcp.transform`                          | `codemode = false` on the `sentinal` MCP server (F12)                    | :235 |
| `ctx.event.subscribe` (`events.ts`)          | `session.created` / `session.deleted` / `session.compaction.ended`       | :241 |

Every registration is feature-checked and individually wrapped; `setup` never throws.

## V2 API facts (spike-verified)

| ID  | Fact                                                                                                                                       | Fixture                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| F1  | `plugins/sentinal/` loads with or without `package.json`; `sentinal.mjs` is **not** loaded; a V1 `plugin` entry only warns                 | `setup.json`                              |
| F2  | `setup` runs **once per location**; `globalThis` shared; `process.cwd()` = server launch dir; runtime is Bun                               | `setup.json` (`setupPerLocation`)         |
| F3  | `ctx.plugin.list()` is `[]` during `setup`                                                                                                 | `setup.json`                              |
| F4  | Event stream is **server-wide**; `session.deleted` / `session.execution.*` carry no location                                               | `events.json`                             |
| F5a | Throw in `execute.before` blocks; model sees the message; `execute.after` not called                                                       | `tool-hooks.json` `beforeThrowBlocks`     |
| F5b | Throw in `execute.after` **discards the result** of a call that already ran                                                                | `tool-hooks.json` `afterThrowOnCompleted` |
| F5c | Thrown/failed tools reach `execute.after` with `status: "error"`, `error: Tool.Error`                                                      | `tool-hooks.json` `afterEdit*`            |
| F5d | Non-zero shell exit is `completed`; code in `result.metadata.exit` / `result.output.exitCode`; background completion skips `execute.after` | `tool-hooks.json` `afterShell*`           |
| F5e | Tools `shell`, `subagent`; file tools take `path`; unknown input keys stripped                                                             | `tool-hooks.json`                         |
| F6  | **No `session.idle` event**; turn end = `session.execution.succeeded/failed`                                                               | `events.json` `eventsObservedTypes`       |
| F7  | `experimental.idle` fires for subagents too; `ctx.session.synthetic` continues the execution and the hook re-fires                         | `session-hooks.json` `idleNudgeSequence`  |
| F8  | Auto-compaction continues the turn by itself; `session.compaction.ended` `reason: "auto"`                                                  | `model-requests.json`                     |
| F9  | `ctx.session.context` → `{type, model:{id, providerID}, tokens}` (not V1's `{info:{role, modelID}}`)                                       | `session-api.json` `sessionContext`       |
| F10 | `ctx.session.list({limit})` → `{data, cursor}`; `Session.time.{updated,busy,idle}`                                                         | `session-api.json`                        |
| F11 | Local MCP server spawned once per location, cwd = location; sidecar socket reachable from the plugin                                       | `mcp-env.json`                            |
| F12 | MCP tools are behind **Code Mode** (`sentinal (49 tools, none shown)`)                                                                     | `model-requests.json`                     |
| F13 | TUI home screen matches the V1 signature; edit permissions match the **absolute realpath**                                                 | `tui-home.json`                           |

## Gotchas

- **No `session.idle` event (F6).** The stop decision runs in `experimental.idle`, which fires
  _before_ the session idles, so it can enforce: `ctx.session.synthetic` (via
  `host.notifyModel`, `v2/host.ts:93`) continues the turn. Budget: 3 nudges per plan-state
  fingerprint (`plan | status | completed/total`), then one `warning` notification
  (`source: "stop-guard"`) and the session may idle. Never for subagent sessions (parent id from
  `session.created.parentID`, else `ctx.session.get`) or while `background` is non-empty. V1 stays
  advisory.
- **Never throw from `execute.after` (F5b)** — the edit is already on disk while the model is told
  it failed. Append the block text to `e.result` content (`appendBlock`, `register.ts:42`).
- **Event stream is server-wide (F4).** Handle `session.created` only when its location realpath
  equals this instance's `ctx.location.directory`; everything else only for **owned** ids.
- **`process.cwd()` is the server's launch dir (F2).** Always use `ctx.location.directory`.
- **One instance, many sessions.** All per-session state lives in `SessionRegistry` (LRU 64);
  never keep a single "current session" on V2 (`sessionMode: "v2-real"`).
- **`ctx.plugin.list()` is empty during `setup` (F3)** — query `GET /api/plugin` after activation.
- **Code Mode (F12).** The adapter turns it off for `sentinal` only, through `ctx.mcp.transform`, in
  memory — the shipped V1-shape `opencode.json` is not changed (V1 would reject V2-only keys).
- **Edit permissions are matched against the absolute realpath (F13).** `src/orca/worker-access.ts:139-140`
  emits a relative deny (V1) **and** `<realpath>/*` (V2); each is inert on the other major. A
  non-realpath `/var/…` deny misses `/private/var/…`. `external_directory` defaults to **allow**.
- **Auto-compaction resumes itself (F8).** On V2, autocontinue is used only to queue context for
  the next `context` hook (`events.ts`), never to resume.
- **Tool vocabulary (F5e).** Normalize in the adapter (`v2/normalize.ts`) **before** the engine;
  engine `*_TOOLS` lists stay V1-named. V2 permission actions: `bash → shell`, `task → subagent`,
  `write`/`patch → edit`.
- **Export only `default` from the V2 bundle.** V1 invokes every function export as a factory; the
  V1 bundle keeps exactly `SentinalPlugin` + `default`.
- **No runtime `@opencode/*` import.** `Plugin.define` is the identity function; the bundle guard
  (`src/cli/target-assets.test.ts`, `EMBEDDED_OPENCODE_PLUGIN_V2` test) forbids any `@opencode/`
  specifier, plus `zod` / `bun:sqlite` / `sqlite-vec` / `@xenova/transformers`.
- **No LSP on V2.** The `lsp` config is accepted but no server runs.
- **No `client.app.log`.** Log to `plugin.debug.log` (`debugLog`); model-visible text goes through
  the `context` hook.

## Types

`@opencode/plugin@2.5.1` is a **type-only devDependency**:
`node_modules/@opencode/plugin/dist/promise/*.d.ts`. For another version:
`npm pack @opencode/plugin@<ver>` and read `package/dist/promise/*.d.ts`. `src/opencode/v2/types.ts`
mirrors the subset Sentinal uses structurally. The root `tsconfig.json` sees only `src/**` —
`bun run typecheck:plugin` (`tsconfig.plugin.json`) covers `sentinal.ts` **and** `sentinal-v2.ts`.

## Testing

```bash
bun test src/opencode/engine/ src/opencode/v2/          # engine + adapter units
bun test targets/opencode/plugins/                      # V1 + V2 load smokes (init never throws)
bun run typecheck:plugin                                # both adapters
bun run embed-assets && bun test src/cli/target-assets.test.ts   # bundle purity, exports, bake
bun test src/cli/commands/                              # install / uninstall / doctor / version
bun test ./tests/e2e/opencode-v2.e2e.ts                 # isolated E2E vs @opencode/cli@2.5.1
sentinal doctor                                         # live: which artifact this OpenCode loads
```

The E2E installs `@opencode/cli@2.5.1` into a temp npm prefix inside the sandbox
(`tests/e2e/harness/sandbox.ts`) and never touches the real `~/.opencode` (OpenCode 1 and 2 cannot
coexist via the package manager). Use `opencode serve` or `--standalone` — the bare command uses a
background service. Put the fake provider in the **global** sandbox config, or a location without
one silently falls back to a hosted model. The dev equivalent of `sentinal doctor` is
`.sentinal/skills/sentinal-live-smoke/scripts/check-versions.sh`.
