# OpenCode 2 (V2 plugin API)

Sentinal supports OpenCode 2 as its **primary** OpenCode target; OpenCode 1 is deprecated but
supported from the same install. Plan: `docs/plans/2026-12-15-opencode-2-support.md`. Every API
fact below was verified against a real `@opencode/cli@2.5.1` in an isolated sandbox — the verdict
is `docs/plans/2026-12-15-opencode-2-support-spike.md` (finding IDs **F1–F13**), the redacted
evidence is `src/opencode/__fixtures__/v2/*.json`.

## Supported versions

⛔ **Only the latest OpenCode 2.x is supported** — no compatibility work for older 2.x minors.
The floor is one constant, `MIN_OPENCODE_V2` (`src/cli/commands/opencode-version.ts`, currently
`2.5.1`): `sentinal doctor` exits 1 below it, `sentinal install` warns, and the E2E harness
(`tests/e2e/harness/opencode-v2.ts`) defaults to it. When a new 2.x ships: re-run the V2 E2E and
the opt-in Claude Agent E2E against it (`OPENCODE_V2_VERSION=<ver>`), bump `MIN_OPENCODE_V2` and
the `@opencode/plugin` devDependency together. `MIN_CLAUDE_CODE` (`2.1.345`, the lowest verified — the real cutoff lies between 2.1.288 and 2.1.345) is the Claude Code
floor for the Claude Agent provider (doctor warns; 2.1.287 fails every request). The runtime
feature checks and the per-session `context`-hook fallback stay: the instruction-entry API is
experimental and may change within 2.x.

## Architecture map

```
src/opencode/engine/          # host-neutral logic, shared by BOTH plugins (bundled into both)
├── host.ts                   # EngineHost (log, messages, sessions, notifyModel), ToolCall/Result/Failure
├── state.ts                  # SessionRegistry (LRU, DEFAULT_MAX_SESSIONS = 64, :24), per-session state
├── engine.ts                 # createSentinalEngine({sessionMode: "v1-eager" | "v2-real"}) (:68, :174)
├── lifecycle.ts              # session created/adopted/deleted
├── tool-before.ts / tool-after.ts / tool-failure.ts   # TDD guard, checks, tracking, capture
├── context.ts / compaction.ts / idle.ts               # keyed entries (ENTRY_KEYS :47, systemEntries :83) / system blocks, compaction context, stop decision
├── helpers.ts                # roots, tddGuardLookup, … (targets/opencode/plugins/sentinal-helpers.ts re-exports it)
└── index.ts                  # public surface — nothing that reaches the SQLite store

src/opencode/v2/              # OpenCode 2 adapter internals
├── types.ts                  # structural V2Ctx / V2Plugin types (no runtime @opencode import)
├── host.ts                   # EngineHost over ctx (session.context → SessionMessage, synthetic)
├── normalize.ts              # shell→bash, subagent→task, path→filePath, exit code
├── register.ts               # hook/transform/event registration (mapping table below)
├── stop-guard.ts             # enforcing experimental.idle guard (NUDGE_BUDGET = 3, :26)
├── entries.ts                # EntrySync: per-session instruction-entry diff + sticky fallback
├── context-sync.ts           # sync points, hints/resume lifecycle, context-hook fallback texts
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

| V2 registration                              | Engine call / behaviour                                                                                            | Line |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---- |
| `ctx.session.hook("prompt")`                 | `contextSync.sync(id, "prompt")` — instruction entries (registered first; absent → every session falls back)       | :113 |
| `ctx.tool.hook("execute.before")`            | `beforeTool` on normalized input; a block is **thrown** (F5a)                                                      | :130 |
| `ctx.tool.hook("execute.after")` `completed` | `afterTool` (exit code F5d); a block is **appended** to the result (F5b); then `sync(id, "after")`                 | :151 |
| `ctx.tool.hook("execute.after")` `error`     | `captureToolFailure`, keyed by call id (F5c); then `sync(id, "after")`                                             | :151 |
| `ctx.session.hook("context")`                | **fallback only**: `contextTexts` (pending / `systemBlocks` for fallback sessions) + `takeContext` → push          | :201 |
| `ctx.session.hook("compaction")`             | `compactionContext` → `e.system.push`, then `contextSync.compaction` puts `sentinal-resume`                        | :216 |
| `ctx.session.hook("experimental.idle")`      | `createStopGuard(…).onIdle` — enforcing (F7)                                                                       | :232 |
| `ctx.tool.transform`                         | adds native `sentinal_tdd_status`                                                                                  | :238 |
| `ctx.mcp.transform`                          | `codemode = false` on the `sentinal` MCP server (F12)                                                              | :269 |
| `ctx.event.subscribe` (`events.ts`)          | `session.created` / `deleted` / `compaction.ended` / `step.started` (→ `contextSync` callbacks, `register.ts:283`) | :282 |

Every registration is feature-checked and individually wrapped; `setup` never throws.

## Instruction entries (standing per-turn context)

On V2, Sentinal's standing context reaches the model as **session instruction entries**
(`ctx.session.instructions.entry.put/remove/list`, experimental API, feature-checked) — not as
`context`-hook system text. V1 is unchanged (`experimental.chat.system.transform`). Plan:
`docs/plans/2026-12-16-opencode-v2-instruction-entries.md` ("Spike Decisions"); spike verdict:
`docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md` (items 1–13).

**Why:**

- **Claude Agent** (OpenCode's built-in `claude-agent` provider) **drops `context`-hook text**;
  entries reach it — the first request's entries end `initialize.appendSystemPrompt`, later changes
  arrive as `<system-update>` parts of the next user message in the same `claude` process.
  Requires **Claude Code ≥ 2.1.345** (2.1.287 fails "did not report its version").
- **Prompt cache:** the system prompt is no longer rewritten when progress changes — every request
  is a byte-identical prefix of the next (spike item 8).
- **Compaction:** entries live in OpenCode's DB and survive manual/auto compaction and server
  restarts (items 6, 11).

**Keys** (`ENTRY_KEYS`, `src/opencode/engine/context.ts:47`; produced by `systemEntries` :83, whose
flattened view is `systemBlocks` :98 — V1 and the fallback channel still use that):

| Key                       | Content                                         | Lifecycle                                                     |
| ------------------------- | ----------------------------------------------- | ------------------------------------------------------------- |
| `sentinal-notifications`  | session notification digest                     | computed once per session, kept                               |
| `sentinal-rules-<12 hex>` | one foreign project's rules (`sha1(identity)`)  | added per project (`foreign-context.ts` `rulesBlocks` :157)   |
| `sentinal-hints`          | drained pre-edit hints, joined                  | one-shot (`takeHints` :172) — see below                       |
| `sentinal-plan`           | `[Sentinal] Active plan: … \| Progress: n/m`    | re-put on change, removed when no active plan (e.g. VERIFIED) |
| `sentinal-routing`        | non-default model routing                       | rarely changes                                                |
| `sentinal-resume`         | post-compaction resume context (`autocontinue`) | owned by the adapter — see below                              |

Ownership = the `sentinal-` prefix; other keys are never touched. Keys must match
`ENTRY_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/` (lowercase only; a bad key is a client-side
`SchemaError`) and `JSON.stringify(value)` ≤ `MAX_ENTRY_VALUE_BYTES = 262_144`
(`src/opencode/v2/entries.ts:65-66`, checked by `isValidBlock` :93 before any call).

**Sync points** (`src/opencode/v2/context-sync.ts`, `runSync` :134): the **`prompt` hook** (every
turn, subagents too — a session's first sync must run here so turn 1's entries land in the first
request's system prompt) and **`tool.execute.after`** (completed and error, in a `finally`). ⛔
**Never the `context` hook**: OpenCode snapshots entries at step start, _before_ that hook, so a put
there lands one step late (spike item 2). The `context` hook only pushes fallback texts
(`contextTexts` :166). Subagent children start with no entries and are synced like any session.

**Hints** (`sentinal-hints`): put at the `execute.after` sync of the tool whose `execute.before`
queued them; removed at a **later** sync — after a `session.step.started` (`stepStarted` :201 arms
it) or at the next `prompt` sync. Never put + remove in one sync window (nothing would be announced).

**Resume** (`sentinal-resume`): put from the V2 **`compaction` hook** (`compaction` :183), not from
`session.compaction.ended` (one step late, item 12). Removed at the first sync after a
`session.step.started` observed after `session.compaction.ended` (`compactionEnded` :208 →
`ended`, `stepStarted` → `armed`). When `onCompactionEnded` returns true, `events.ts:93` skips its
`takeContext` queue; fallback sessions keep `takeContext`.

**`EntrySync`** (`src/opencode/v2/entries.ts`, `createEntrySync` :120): per session it diffs the
desired set against what it last wrote and puts/removes only changes (`putOne` :251 skips an
unchanged value). Operations of one session are serialized; the map is an LRU of 256 sessions.

- **Reconcile:** the first sync per session per process calls `entry.list` (`seed` :205) and seeds
  every `sentinal-*` key — entries outlive the OpenCode server and Sentinal's memory.
- **Sticky per-session fallback** (`switchToFallback` :183): any rejection (`SchemaError`,
  `InstructionEntryValueTooLargeError`, anything else) or an invalid block switches that session to
  the `context` hook **for good**, after removing what it wrote. One channel per block — never
  both. The API absent, or the `prompt` hook unavailable (`register.ts:125`), means every session
  is fallback from the start.
- **Failed cleanup:** a key whose removal failed on the switch is `stale`; its fallback text is
  **not** pushed (the old entry still delivers it) — except `sentinal-plan`, pushed with
  `PLAN_SUPERSEDES_SUFFIX` (" (current — supersedes any earlier Sentinal plan entry)", :69) so the
  fresh value wins over the stale entry (`fallbackTexts` :164).
- **`Session.NotFoundError`** (`isNotFoundError` :85) → the session is just forgotten, no fallback.
  `session.deleted` → `contextSync.deleted` → `forget`; plugin unload → `removeAll` per owned
  session, bounded by `UNLOAD_TIMEOUT_MS = 1000` (`context-sync.ts:92`).

**How the model sees changes** (spike items 1, 3, 4, 13):

- Entries existing before a session's first request render **in the system prompt** as
  `<context key="KEY">\nVALUE\n</context>` (sorted by key, unescaped).
- Later puts/updates/removals arrive at the next step start as a **user-role**
  `<system-update>…</system-update>` notice, HTML-escaped (`&lt;context key="KEY"&gt;`):
  `The context under "KEY" changed and supersedes the previous value:` /
  `The context under "KEY" no longer applies. Disregard it.`
- ⛔ The **system prompt is frozen per compaction epoch**: old values stay there and in earlier
  notices until a compaction re-snapshots. Tests must assert on the **notice**, never on the
  absence of the old text. Every change adds a notice to history (token cost) — re-put only on
  real change and keep `sentinal-plan` short.

**Testing:**

```bash
bun test src/opencode/engine/ src/opencode/v2/          # EntrySync, context-sync, register units
bun run build:cli && bun test ./tests/e2e/opencode-v2.e2e.ts   # fake model: entry in system prompt, update/removal notices
SENTINAL_E2E_CLAUDE_AGENT=1 bun test ./tests/e2e/opencode-v2-claude-agent.e2e.ts   # opt-in, real Claude login
PROBE_CLAUDE_BIN=<claude ≥ 2.1.345> bun tests/e2e/claude-agent-probe.e2e.ts       # manual probe (no bun:test)
```

The Claude Agent E2E is not in the default `e2e` script (needs a real Claude Code login, costs a
few haiku requests) and skips with a reason when Claude Code < 2.1.345 or not logged in. Install a
private copy without touching the global one:
`npm install --prefix "$TMPDIR/opencode/cc348" @anthropic-ai/claude-code@2.1.348`. Both Claude
tests run `claude` through a wrapper that restores the real `HOME` and unsets `CLAUDE_CONFIG_DIR`,
wait for `claude-agent/<model>` in `/api/model` before prompting (else OpenCode silently falls back
to `opencode/*-free`), and delete the `~/.claude/projects/*sentinal-e2e*` transcripts they create.
OpenCode's own view: `<sandbox>/.local/share/opencode/opencode.db`, tables `instruction_entry` /
`instruction_state`; the `session.instructions.updated` event carries the delta and notice text.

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
  it failed. Append the block text to `e.result` content (`appendBlock`, `register.ts:51`).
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
- **Auto-compaction resumes itself (F8).** On V2, autocontinue only supplies the resume context —
  the `sentinal-resume` entry, or (fallback sessions) the `takeContext` queue for the next
  `context` hook (`events.ts`) — never a resume.
- **Tool vocabulary (F5e).** Normalize in the adapter (`v2/normalize.ts`) **before** the engine;
  engine `*_TOOLS` lists stay V1-named. V2 permission actions: `bash → shell`, `task → subagent`,
  `write`/`patch → edit`.
- **Export only `default` from the V2 bundle.** V1 invokes every function export as a factory; the
  V1 bundle keeps exactly `SentinalPlugin` + `default`.
- **No runtime `@opencode/*` import.** `Plugin.define` is the identity function; the bundle guard
  (`src/cli/target-assets.test.ts`, `EMBEDDED_OPENCODE_PLUGIN_V2` test) forbids any `@opencode/`
  specifier, plus `zod` / `bun:sqlite` / `sqlite-vec` / `@xenova/transformers`.
- **No LSP on V2.** The `lsp` config is accepted but no server runs.
- **No `client.app.log`.** Log to `plugin.debug.log` (`debugLog`); model-visible standing context
  goes through instruction entries (the `context` hook only for fallback sessions).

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
