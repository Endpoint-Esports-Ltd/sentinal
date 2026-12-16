# OpenCode 2 Instruction Entries — Spike Verdict (Task 1)

Date: 2026-12-16 · Plan: `docs/plans/2026-12-16-opencode-v2-instruction-entries.md` (Task 1)
Environment: `@opencode/cli@2.5.1` (`opencode serve`, sandbox HOME, macOS arm64), Sentinal installed
by the real installer; a fake OpenAI-compatible model (request bodies recorded) and
`claude-agent/haiku` through Claude Code **2.1.348** (stdin of the `claude` process captured).
Fixture: `src/opencode/__fixtures__/v2/instruction-entries.json` (redacted; section names quoted
below as `fx.<name>`). Durable probe: `tests/e2e/claude-agent-probe.e2e.ts`.

Method: a probe plugin (`zz-probe`) executed scripted `put`/`remove`/`list` calls through
`ctx.session.instructions.entry` from the `prompt`, `context`, `compaction`, `experimental.idle`,
`tool.execute.before/after` hooks and from `ctx.event.subscribe` events (`session.step.ended`,
`session.compaction.ended`, …), keyed by `<session>:<trigger>:<n-th call>`, with unique `ZQ-*`
tokens per variant; the driver also used the REST routes
(`GET|PUT|DELETE /api/experimental/session/:id/instructions/entries[/:key]`). 22 + 12 + 12 fake
requests, 11 Claude model requests in total.

## Verdict

| #   | Question                                                    | Verdict | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Where/how an entry appears                                  | ✅      | Entries that exist before a session's **first** request are rendered **in the system prompt** (inside the core instructions part, after `</env>`) as `<context key="KEY">\nVALUE\n</context>` blocks, sorted by key, **unescaped**. Everything put later arrives as a **user-role** message `<system-update>\n…\n</system-update>` whose `<context>` tags and value are **HTML-escaped** (`&lt;context key="KEY"&gt;`, `<`→`&lt;`, `&`→`&amp;`; `"` not escaped). The model sees the bare key (`pa`), never `api/pa`; `api/<key>` appears only in metadata (context-hook `e.system[i].metadata.experimental.instructions[].key`, `session.instructions.updated.delta`, OpenCode's DB). Object values are pretty-printed JSON. `fx.firstRequest_putInPrompt_and_REST_beforePrompt`, `fx.secondStep_putInContextHookOfStep1`, `fx.nextTurn_betweenTurnChanges_and_escaping`, `fx.objectValue`, `fx.contextHookSystemView`. Claude Agent: the same `<context>` blocks end `initialize.appendSystemPrompt`; later changes are `<system-update>` text parts in the next user message (`fx.claudeAgent.turnsProcess`). |
| 2   | Sync point: `put` in `context` hook / `prompt` hook          | ❌ / ✅ | **`context` hook is one step late**: a put in the context hook of step N is announced in step N+1 (fake: `ca` put in context #1 → request 2; Claude: `cl-ctx` put in turn 1's context hook → turn 2). OpenCode snapshots the entries at **step start, before** the context hook (`session.instructions.updated` fires just before each context call — `fx.instructionsUpdatedTimeline_F1`). **`prompt` hook is on time**: turn 1 → in the first request's system prompt; turn ≥ 2 → a `<system-update>` placed right **before** that turn's user message (`fx.promptHookPutOnTurn2`). **`tool.execute.before/after` are on time** for the next step (`fx.toolHookPuts`; Claude Agent too: a put in `execute.after` of a `read` call reached Claude in the same turn). Event-handler puts (`session.step.ended`) race the next snapshot and lost it (landed 2 steps later).                                                                                                                                                          |
| 3   | Update (same key, new value)                                | ✅      | Announced at the next snapshot as `<system-update>\nThe context under "KEY" changed and supersedes the previous value:\n&lt;context key="KEY"&gt;\nNEW\n&lt;/context&gt;\n</system-update>`. Nothing is replaced: the **system prompt keeps the first value** until a compaction, and every earlier announcement stays in history. Several changes in one step are one `<system-update>` (keys sorted). `fx.fourthStep_updateAndRemovals`.                                                                                                                                                                                                                                                                                                                                      |
| 4   | `remove`                                                    | ✅      | Announced at the next snapshot: `The context under "KEY" no longer applies. Disregard it.` (inside `<system-update>`). The value stays visible in the system prompt / earlier history until a compaction re-snapshots. Removing a missing key succeeds (no-op, no notice).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 5   | Claude Agent gets later updates/removals?                   | ✅      | One `claude` process (`--input-format stream-json`) serves consecutive turns; updates/removals arrive as `<system-update>` text parts prepended to the next user message, and haiku correctly reported `ZQ-CLPLAN-v1(stale) … ZQ-CLPLAN-v2`. After a compaction OpenCode starts a **new** process whose `appendSystemPrompt` carries the **current** entries. Pre-Mortem 4 does **not** apply. `fx.claudeAgent`.                                                                                                                                                                                                                                                                                                                                   |
| 6   | Compaction (manual + auto)                                  | ✅      | Entries survive both. At compaction OpenCode **re-snapshots**: the next request's system prompt lists the entries as of compaction start (fake `fx.manualCompaction_nextTurn`, Claude `fx.claudeAgent.afterCompactionProcess`); changes made during/after the compaction are announced as usual — with the fake provider the `<system-update>` is **merged into the `<conversation-checkpoint>` user message** (`fx.postCompactionPromptPut_mergedIntoCheckpoint`), with Claude it is a separate text part of the same user message. The summary request itself carries the (old) system snapshot.                                                                                                                                                                       |
| 7   | Subagent child sessions                                     | ✅      | Children **start empty**: the child's first request has no parent entries and `entry.list(child)` is `[]` (`fx.subagentChildFirstRequest`). The `prompt` hook **does** fire for the child session (its text starts `You are a subagent spawned by another session.`).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 8   | Prompt-cache effect                                         | ✅      | Fake: across 7 consecutive requests of one session (updates, removals, new keys) every request's messages are a byte-identical prefix of the next, system prompt included. Claude: `cache_read_input_tokens` 0 → 28 571 → 28 965 across turns with updates (`fx.claudeAgent.usagePerResult`). Only a compaction rewrites the system prompt. (Contrast: today's context-hook digest changed the system text between two server runs of the same session.)                                                                                                                                                                                                                                                                                |
| 9   | Error shapes                                                | ✅      | Plugin API (`ctx.session.instructions.entry`), thrown objects with `_tag`/`name`: bad key (`a/b`, `""`, **any uppercase**) → `SchemaError` "Expected a string matching the RegExp ^[a-z0-9][a-z0-9._-]*$" (client-side, no HTTP); value > 262 144 **JSON-encoded bytes** → `InstructionEntryValueTooLargeError` `{actualBytes, maxBytes: 262144}` (a 262 142-char string = 262 144 bytes is accepted); unknown or deleted session (put/list/remove) → `Session.NotFoundError` `{sessionID}` (empty `message`); remove of a missing key → resolves. REST: 400 `InvalidRequestError`, 413, 404 `SessionNotFoundError`, 204. `fx.errors`.                                                                                                                                |
| 10  | Hints: one-shot entry seen exactly once?                    | ⚠️      | A put+remove pair is announced **once** as new content (next request) and then as `…no longer applies. Disregard it.`, but the hint text **stays in history** for every later request (append-only) — "exactly once" is impossible with entries. Timing equals today's hook push when the put happens in `tool.execute.before/after` (both reach the request after the tool result). A put and remove before the same snapshot produce no announcement at all.                                                                                                                                                                                                                                                                                                                  |
| 11  | Persistence across server restarts                          | ✅      | Entries live in OpenCode's DB (`instruction_entry`, plus `instruction_state` with the announced snapshot). After stopping and restarting `opencode serve` on the same data dir, `entry.list` returns the same entries and the next request carries the unchanged history (no re-announcement). `list` returns bare keys (`rest`, not `api/rest`) and omits removed ones. `fx.restart`. **Reconcile on first sync is required.**                                                                                                                                                                                                                                                                                                                   |
| 12  | Resume timing after auto-compaction                         | ✅ / ❌ | A put in the **`compaction` hook** (runs before the summary request) is announced in the **first continued request** (`fx.autoCompaction_firstContinuedRequest_putInCompactionHook`; a `remove` there likewise, `fx.removalInCompactionHook`). A put from the **`session.compaction.ended` event** lands one step late — the continued turn's **second** request (`fx.autoCompaction_secondStep_putOnCompactionEndedEvent`). `session.step.ended` fires after each step, but a put/remove from it loses the race with the next step's snapshot (+1 step).                                                                                                                                                                                                                  |
| 13  | History visibility / exact E2E text                         | ✅      | Old values remain visible (system prompt + earlier announcements); assertions must look for the **announcement**, never for the absence of the old text. Exact strings below (Decisions → E2E).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Also observed: `ctx.session.instructions.entry` has exactly `list`, `put`, `remove`; each call took
0–2 ms in-process. `session.instructions.updated` carries `{sessionID, delta: {"api/k": <sha256> |
"removed"}, text}` (the text the model will get) — a cheap way to observe delivery. A re-put of an
identical value was not tested (EntrySync never re-puts an unchanged value anyway).

## Decisions for Tasks 3–5

1. **Sync points (changes Tasks 3/4; the plan's default "inside the `context` hook" is wrong).**
   Sync in the **`prompt` hook** (every turn, including subagent sessions) and in
   **`tool.execute.after`** (both `completed` and `error`). These land in the very next model
   request; turn 1's land in the system prompt itself. Do **not** rely on the `context` hook for
   entries: anything synced there is one step late. The `context` hook keeps only the per-session
   fallback channel (`pending` texts). Optionally also sync in `tool.execute.before` (on time too,
   needed only if a hint is produced there and must reach the request after that tool).
   **First-request guarantee:** because the first request's entries come from the `prompt` hook,
   the first sync of a session MUST run there (also covers the reconcile `list`).
2. **Hints → entries** (`sentinal-hints`). Put the drained hints at the sync in
   `tool.execute.after` of the tool whose `execute.before` queued them (reaches the same request
   today's hook push reaches); remove the key at the next sync that runs after that request was
   sent (next `execute.after` or `prompt`). The model sees the hint once as new content, then a
   "no longer applies. Disregard it." notice; the text stays in history (accepted — it is how every
   other entry behaves, and it is what makes hints reach Claude Agent). Never put and remove in the
   same sync window (nothing would be announced). The E2E asserts the hint appears in **exactly one
   `<system-update>` announcement**, not "exactly one request".
3. **Resume → entry, put from the `compaction` hook** (not from `session.compaction.ended`, which
   is one step late). Compute the resume text in the V2 `compaction` hook (where
   `compactionContext` already runs) and put `sentinal-resume`; it is then announced in the first
   continued request (auto) or the next turn's first request (manual). **Removal trigger:** the
   first regular sync (`execute.after` / `prompt`) that runs after a `session.step.started` event
   observed after `session.compaction.ended` for that session — i.e. after the first post-compaction
   request was built. Never remove it in the `prompt` hook that precedes that request (put+remove
   before one snapshot = never shown). Fallback-mode sessions keep today's `takeContext` path.
4. **Subagents: sync them like any session.** Children do not inherit the parent's entries and their
   `prompt` hook fires, so the same sync points work. (Today the context hook pushes into child
   sessions too, so this keeps parity.)
5. **Reconcile is needed (item 11).** The first sync per session per process calls `entry.list`
   (keys come back without `api/`) and seeds the map with every `sentinal-*` key; entries outlive
   the OpenCode server and Sentinal's in-memory map.
6. **Keys:** must match `^[a-z0-9][a-z0-9._-]*$` — lowercase only; validate before calling (a bad
   key throws `SchemaError` client-side). The planned keys (`sentinal-plan`, `sentinal-routing`,
   `sentinal-notifications`, `sentinal-hints`, `sentinal-resume`, `sentinal-rules-<12 lowercase
   hex>`) are valid. Size check: `JSON.stringify(value)` byte length ≤ 262 144.
7. **Fallback triggers (Task 3):** any thrown `SchemaError` / `InstructionEntryValueTooLargeError`
   is a Sentinal bug or oversize value → treat like any rejection (session → fallback).
   `Session.NotFoundError` on a deleted session → just `forget` the session (no fallback needed).
8. **E2E assertion text (Task 5, fake model, plan key `sentinal-plan`).** Join `textOf` over **all**
   user-role messages of a request (the fake provider merges a notice into the preceding
   checkpoint message after compaction):
   - **Truth 2 (first turn, plan IN_PROGRESS):** the system text contains
     `<context key="sentinal-plan">\n[Sentinal] Active plan: ` exactly once and contains
     `[Sentinal] Active plan:` exactly once (i.e. not also as a separate plugin system part).
   - **Truth 3a (progress changed between turns):** the next turn's first request's user text
     contains
     `The context under "sentinal-plan" changed and supersedes the previous value:\n&lt;context key="sentinal-plan"&gt;\n[Sentinal] Active plan: `
     followed (in the same notice) by the new `Progress: 1/1` (or the new task). Do **not** assert
     that the system text lost the old line — it keeps it until a compaction.
   - **Truth 3b (plan VERIFIED):** the next turn's user text contains
     `The context under "sentinal-plan" no longer applies. Disregard it.`
   - Truth 5 (Claude Agent): `initialize.appendSystemPrompt` of the first `claude` spawn contains
     `<context key="sentinal-plan">\n[Sentinal] Active plan: `; an update shows up as a user-message
     text part containing `<system-update>` and `&lt;context key="sentinal-plan"&gt;`.
9. **Surprises to carry into the docs (Task 6):** the system prompt is frozen per compaction epoch
   (old values stay there, superseded by notices); every change adds a notice to history (token
   cost grows with change frequency — keep `sentinal-plan` short and only re-put on real change);
   notices are HTML-escaped; Claude Agent coverage is full (initial snapshot + updates), not just
   the first snapshot.

## Contradictions with the plan

- **Assumption 1 / Pre-Mortem 1:** a put in the `context` hook is **not** visible in that request —
  the default sync point of Task 4 must change to `prompt` + `tool.execute.after` (Decision 1).
- **Assumption 2 refined:** changes are announced at the next **step start**, which happens before
  the `context` hook and ~0–1 ms after `session.step.ended`.
- **Pre-Mortem 4 does not happen:** Claude Agent receives later updates and removals.
- **Plan's `events.ts` resume design** (put from `compaction.ended`, remove "after the next step")
  lands one step late; use the `compaction` hook (Decision 3).
- **Task 3 "hints stay `pending`"** is superseded by Decision 2 (entries work; "exactly once" is
  replaced by "announced once").
- **Keys are lowercase-only** — the plan said only "slash-free".

## Reproducing

- Fake-model drivers were throwaway (`$TMPDIR/opencode/ientries/*.ts`); the durable asset is
  `tests/e2e/claude-agent-probe.e2e.ts` (manual: `bun run build:cli && PROBE_CLAUDE_BIN=… bun
tests/e2e/claude-agent-probe.e2e.ts`; 2 haiku requests; prints `entryInSystemPrompt`,
  `hookMarkerInSystemPrompt: false`, `updateAsSystemUpdate`, removes its transcript folder).
- **Claude Code ≥ 2.1.348 is required** (2.1.287 fails "did not report its version"). Install one
  without touching the global install:
  `npm install --prefix "$TMPDIR/opencode/cc348" @anthropic-ai/claude-code@2.1.348`, then
  `PROBE_CLAUDE_BIN="$TMPDIR/opencode/cc348/node_modules/.bin/claude"` (macOS clears `$TMPDIR`).
- OpenCode's own DB for a sandbox: `<sandbox>/.local/share/opencode/opencode.db` — tables
  `instruction_entry` (current values, `removed` flag), `instruction_state` (`epoch_start`,
  `through_seq`, `initial_values`, `current_values`) and `session_message` rows of type `system`
  with `metadata.notice: "instructions"` (the announcements).
- Real home: Claude Code wrote transcripts to `~/.claude/projects/*sentinal-e2e*` (deleted) and
  rewrote `~/.claude.json` (+151 bytes, no `sentinal-e2e` keys — Claude Code's own bookkeeping on
  launch); real-escape checks passed for every run.
