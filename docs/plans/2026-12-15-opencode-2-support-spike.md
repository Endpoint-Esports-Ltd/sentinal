# OpenCode 2.5.1 Spike — Verdict

Task 1 of `docs/plans/2026-12-15-opencode-2-support.md`. Recorded 2026-12-15 on macOS arm64.

## Setup

- `npm install --prefix <tmp>/oc2 @opencode/cli@2.5.1` (`opencode v2.5.1`). Types from
  `npm pack @opencode/plugin@2.5.1 @opencode/schema@2.5.1`.
- Every OpenCode process ran under `env -i HOME=<tmp>/home XDG_{CONFIG,DATA,STATE,CACHE}_HOME=<tmp>/home/…
  PATH=<tmp>/bin:$PATH SENTINAL_HOME=<tmp>/home/.sentinal SENTINAL_NO_AUTO_SETUP=1` — no `OPENCODE*` var
  inherited. Server: `opencode serve --port 47812` (never the background service; the TUI ran with
  `--standalone`). API: `/api/*`, HTTP basic auth `opencode:<password printed at start>`.
- Fake model: a Bun OpenAI-compatible `/v1/chat/completions` server (SSE) returning scripted tool calls
  keyed on a word in the last user message, configured as a V2-native `providers.fake`
  (`package: "@opencode/ai/providers/openai-compatible"`, `settings.baseURL`) in the **project**
  config `<work>/.opencode/opencode.jsonc`, `model: "fake/probe"`.
- Global config `<home>/.config/opencode/opencode.json` = shipped `targets/opencode/opencode.json`
  with two changes: `plugin: ["./plugins/sentinal.mjs"]` (instead of the npm entry) and the four
  network MCP servers (`context7`, `web-search`, `grep-mcp`, `web-fetch`) removed. The `sentinal`
  MCP entry, `permission`, `agent` and `lsp` blocks were kept verbatim. `sentinal` on PATH was a
  logging wrapper around `bun src/cli/index.ts`.
- Layout (as Task 8 will ship): `plugins/sentinal/index.js` (probe, plain object
  `export default { id: "sentinal", async setup(ctx) {…} }`, no runtime import) +
  `plugins/sentinal/package.json` `{"name":"sentinal","type":"module"}`, next to
  `plugins/sentinal.mjs` (the current V1 bundle from `bun run build:opencode`). Run 2 and 3 removed
  the `package.json`.
- The probe logged JSONL: setup payload (`ctx.app`, `ctx.location`, `process.versions`,
  `process.cwd()`, setup count), `ctx.plugin.list()`, `ctx.tool.list()`, every
  `ctx.event.subscribe()` event, `execute.before/after`, `prompt`/`context`/`compaction`/
  `experimental.idle` payloads, and inside `experimental.idle` `ctx.session.context/get/list` and a
  `ctx.session.synthetic` nudge (1 or 3 per session, by scenario).

## Verdict

Evidence paths are under `src/opencode/__fixtures__/v2/` (redacted: `/sandbox` = sandbox root,
`/Users/USER` = home; no secrets or capabilities were present).

| #   | Item                                                                                                                                | Verdict | Evidence                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `plugins/sentinal/index.js` auto-discovered (with and without `package.json`), id `sentinal`; `sentinal.mjs` not loaded; V1 entry only warns; V1-shape config loads | ✅      | `setup.json` (`apiPluginListSentinalWith/WithoutPackageJson`, `serverLogV1PluginEntry`, `setupPerLocation`)                                                                                                                                        |
| 2   | Throw in `execute.before` blocks, model sees the message; throw in `execute.after`                                                  | ✅      | `tool-hooks.json` `beforeThrowBlocks`, `afterThrowOnCompleted`; `events.json` `session.tool.failed(before-hook-throw)`                                                                                                                             |
| 3   | Thrown tool → `execute.after` `status:"error"`; shell exit code location                                                            | ✅      | `tool-hooks.json` `afterEditMismatchError`, `afterEditPermissionDenied`, `afterShellExit3`, `afterShellExit0`, `afterShellBackground`                                                                                                              |
| 4   | `context` hook `system.push({type:"text"})` reaches the model                                                                       | ✅      | `model-requests.json` `contextHookReachesModel` (system ends with `PROBE_CONTEXT_MARKER <sessionID>`); `session-hooks.json` `context`                                                                                                              |
| 5   | `compaction` payload, `session.compaction.ended`, continuation after auto-compaction                                                | ✅      | `session-hooks.json` `compaction`; `events.json` `session.compaction.ended`, `session.compaction.ended(auto)`; `model-requests.json` `compactionRequest`, `afterMidTurnAutoCompaction`                                                            |
| 6   | `experimental.idle` + `ctx.session.synthetic` continues; `background`; hook re-fires after the nudged turn                         | ✅      | `session-hooks.json` `idleNudgeSequence`, `idleWithShellBackground`, `syntheticResult`; `model-requests.json` `idleNudges`; `events.json` `session.inbox.enqueued(synthetic-nudge)`, `session.inbox.enqueued(background-shell-result)`             |
| 7   | Shape of `session.created` (id, parent id), `session.deleted`, `session.idle`                                                       | ⚠️      | `events.json` `session.created`, `session.created(child)`, `session.deleted`; **no `session.idle` event exists** (see finding F6)                                                                                                                  |
| 8   | `ctx.session.context` shape vs `SessionMessage` (`src/sessions/token-usage.ts`)                                                     | ✅      | `session-api.json` `sessionContext` — different shape, mapping needed (F9)                                                                                                                                                                         |
| 9   | `ctx.session.list` fields usable for liveness                                                                                       | ✅      | `session-api.json` `sessionListPage`, `sessionGetChild`                                                                                                                                                                                            |
| 10  | MCP local server cwd/env; sidecar Unix socket reachable from the plugin                                                             | ✅      | `mcp-env.json`; `setup.json` `spawnSentinalVersion`, `sidecarHealthOverUnixSocket`                                                                                                                                                                 |
| 11  | TUI home-screen text; `OPENCODE_CONFIG_CONTENT` with V1 relative `permission.edit` denies                                           | ⚠️      | `tui-home.json` ✅ (matches the existing V1 signature); config content is honoured but **V1 relative-path edit denies are NOT** — only absolute (realpath) ones (F13)                                                                              |

## Findings

### Loading (item 1)

- **F1.** `plugins/sentinal/` loads as a local plugin both with `{"name":"sentinal","type":"module"}`
  and with no `package.json`; `/api/plugin` lists `{"id":"sentinal","source":{"type":"local",…},
"state":{"status":"active"}}`. `plugins/sentinal.mjs` is **not** auto-loaded; the V1 config entry
  produces only `WARN "configured plugin path must be a directory"`. The shipped V1-shape config
  (`permission`, `agent`, `mcp.sentinal`, `lsp`) loaded with no other warning; the `build` agent's
  `edit: {"*": "allow"}` was applied (edits ran without a prompt). No V1-bundle guard is needed
  (Task 7's conditional).
- **F2.** `setup` runs **once per location** (a second directory got its own instance; `globalThis`
  is shared — same process). `process.cwd()` is the **server's launch directory**, not the
  instance's location: use `ctx.location.directory` everywhere. Runtime is **Bun 1.4.4**
  (`process.versions.bun`), so `fetch(…, {unix})` and `node:child_process` work.
- **F3.** `ctx.plugin.list()` called **during `setup` returns `[]`**; the plugin appears only after
  activation (`GET /api/plugin`). Truth 4's E2E check must query after setup.
- **F4.** The **event stream is server-wide**: the instance for location A also receives location
  B's events. `session.deleted`, `session.execution.*` and `session.usage.updated` carry **no
  `location`**. Tool and session hooks are location-scoped (only the owning instance is called).
  The adapter must filter events by session ownership (sessions it saw `session.created` for at its
  own `location.directory`, or `ctx.session.get`).

### Tool hooks (items 2, 3)

- **F5a.** Throwing in `execute.before` blocks the call: `session.tool.failed`
  `{error:{type:"unknown", message:"<thrown message>"}}`, the model receives the tool message
  `{"error":{"type":"unknown","message":"…"},"content":[]}` and continues. `execute.after` is **not**
  called for a blocked call.
- **F5b.** Throwing in `execute.after` on a **completed** call turns the call into a failure: the
  tool's result is **discarded** and the model sees only the thrown message (tool already ran — e.g.
  an edit is on disk while the model is told it failed).
- **F5c.** Thrown/failed tools reach `execute.after` with `status:"error"`, `error` a `Tool.Error`
  (`message`, `_tag:"Tool.Error"`). Edit mismatch → `session.tool.failed` `type:"tool.execution"`;
  permission deny → `type:"permission.rejected"`, `message:"Permission denied: edit"`.
- **F5d.** A non-zero shell exit is `status:"completed"`; the exit code is in **`result.metadata.exit`**
  and **`result.output.exitCode`** (`result.content` also ends with `Exit code: 3`). A backgrounded
  shell returns `output.exitCode: null`; its completion does **not** fire `execute.after` — it
  arrives as a synthetic `<background-result kind="shell" …>` inbox item (`metadata.exit`).
- **F5e.** **V2 tool names and argument names differ from V1:** `shell` (not `bash`), `subagent`
  (not `task`), and file tools take **`path`** (`read`, `edit`, `write`; no `filePath`). Unknown
  input keys are stripped (`description` is gone from `shell` input). `patch` exists in
  `ctx.tool.list()` but was not offered to this model. MCP and plugin-namespace tools run inside
  **Code Mode** (`execute`); hook events carry a `codemode` flag (always `false` here — Code Mode
  calls were not exercised).

### Session hooks and events (items 4–7)

- **F6.** **There is no `session.idle` event.** Turn end is `session.execution.succeeded` /
  `session.execution.failed` (both `{sessionID}` only). Observed types are listed in
  `events.json` `eventsObservedTypes`. `session.created.data` = `{sessionID, projectID, location,
subpath, slug, title, version, parentID?, agent?}` (child sessions carry `parentID`).
  `session.deleted.data` = `{sessionID}`, emitted for the parent and recursively for its children.
- **F7.** `experimental.idle` `{sessionID, background[]}` fires at the end of every turn, **including
  subagent sessions** (the payload has no parent id — use the `session.created` `parentID` or
  `ctx.session.get`). `ctx.session.synthetic({sessionID, text})` from inside the hook continues the
  same execution: the model receives the text as a **user-role** message, and the hook fires again
  when that turn ends (3 nudges → 3 extra model requests → 4 hook calls). `background` lists
  `{kind:"shell", sessionID, shellID, command}` while a background shell runs; its completion wakes
  the session and the hook runs again with `background: []`.
- **F8.** Compaction: the `compaction` hook receives the same request shape (`system`, `messages`,
  `tools`, `agent`) and its pushed system text reaches the summary request. Manual compaction
  (`POST /compact`) emits `session.compaction.started/ended` (`reason:"manual"`) and does **not**
  trigger `experimental.idle`. **Auto-compaction mid-turn continues the turn by itself** (the next
  request starts with `<conversation-checkpoint>` and the model keeps working) —
  `session.compaction.ended` `reason:"auto"`. Sentinal's V1 autocontinue is therefore unnecessary on
  V2 except to inject context. A summary that does not follow OpenCode's template fails with
  `session.compaction.failed` (`"Compaction summary did not match the required template"`).

### Session API (items 8, 9)

- **F9.** `ctx.session.context({sessionID})` returns a flat array:
  `{id, type:"user", text}` and `{id, type:"assistant", agent, model:{id, providerID}, content[],
finish, cost, tokens:{input, output, reasoning, cache:{read, write}}}` — **not** V1's
  `{info:{role, modelID, providerID, tokens}}`. `tokens` has the same shape; the host must map
  `type→role`, `model.id→modelID`.
- **F10.** `ctx.session.list({limit})` → `{data: Session[], cursor:{previous, next}}` (paged).
  `Session` = `{id, parentID?, projectID, agent?, cost, tokens, outcome?, time:{created, updated,
busy?, idle?}, title, location:{directory}}`. `id` + `time.updated` suffice for
  `session-liveness.ts`; `time.busy`/`time.idle` are better signals.

### Processes (item 10)

- **F11.** The shipped local MCP entry (`sentinal mcp-server`) is spawned **once per location**,
  cwd = the location directory, env = the server's env (plus `OPENCODE_PRINT_LOGS`; no session ids).
  The plugin's `spawnSync("sentinal", ["--version"])` ran with cwd = the server's cwd. The sandbox
  sidecar (auto-started by the MCP server) answered `GET /health` over `<SENTINAL_HOME>/sidecar.sock`
  from inside the plugin (`fetch` with `unix`) once it was up (~15 s after setup; `ENOENT` at setup).
- **F12.** The model sees MCP servers only as a Code Mode catalog line
  (`- sentinal (49 tools, none shown)`); `sentinal_*` tools are **not** direct tools. Skills that say
  "call `sentinal_spec_init`" depend on the model using `execute` / `tools.sentinal.*`.

### TUI and worker permissions (item 11)

- **F13.** `opencode --standalone` home screen (`tui-home.json`) matches **both** existing
  `HOME_SCREEN_SIGNATURES` patterns (`█▀▀█ █▀▀█ █▀▀█ █▀▀▄` logo row and `┃  Ask anything…`); the
  footer shows `2.5.1`. `OPENCODE_CONFIG_CONTENT` is honoured and V1 shapes in it are normalized,
  but edit resources are matched against the **absolute** path: a V1 relative deny
  (`"../coordsib/*"`, as `worker-access.ts` emits) did **not** stop an edit; an absolute deny on the
  realpath (`/private/var/…/abssib/*`) did (`permission.rejected`); an absolute deny on the
  non-realpath form (`/var/…/abssib/*`) did **not** match a `/private/var/…` tool path.
  `external_directory` defaults to allow (an edit outside the worktree with no rule ran without a
  prompt).

### Harness notes for Task 10

- A location whose config has no provider silently fell back to the hosted
  `opencode/muse-ember-1.1-free` model (a network call). Put the fake provider in the **global**
  sandbox config, or disable the `opencode` provider.
- The bare `opencode` command uses a background service; use `serve` or `--standalone`.
- `POST /api/session` `{title, location:{directory}}`, `POST /api/session/:id/prompt` `{text}`,
  `POST /api/experimental/session/:id/wait`, `POST /api/session/:id/compact`, `DELETE
/api/session/:id`, `GET /api/plugin`, OpenAPI at `/openapi.json` (auth required).
- V2 docs ("Support V1") allow one default export carrying both `{id, setup}` and V1 `server()`; the
  two-bundle design remains valid.

## Escape check

- `find ~/.config/opencode ~/.opencode -type f | xargs shasum` before/after: identical (6901 files);
  `find … -newer <marker>`: none.
- Real `~/.sentinal`: only `memory.db-wal`'s mtime changed (the live Sentinal of the coordinating
  session; size unchanged). Read-only query of the real `memory.db`: 0 rows in `observations`,
  `sessions`, `specs`, `tdd_cycles`, `notifications` with a sandbox `project_path`; no real log names
  the sandbox. No `opencode` launchd job or `~/Library/LaunchAgents` entry was created.
- Processes started (fake server, three `serve` runs, the TUI) were stopped by PID; the sandbox
  sidecar shut itself down with its MCP servers; `ps axeww` shows no process with the sandbox HOME.
