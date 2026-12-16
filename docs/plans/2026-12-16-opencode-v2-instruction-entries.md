# OpenCode 2 Instruction Entries Implementation Plan

Created: 2026-12-16
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** On OpenCode 2, Sentinal's standing per-turn context (active plan, foreign-project rules,
model routing, notification digest, post-compaction resume context, and — if the spike allows —
pre-edit hints) reaches the model through **session instruction entries**
(`ctx.session.instructions.entry.put/remove`) instead of `context`-hook system text, so it survives
compaction, stops rewriting the system prompt on every progress change, and reaches the built-in
**Claude Agent** provider, which drops `context`-hook text.

**Architecture:** The engine keeps producing the same strings but labels each with a stable **key**
(`systemEntries(sessionID): {key, text}[]`). A new V2 `EntrySync` (`src/opencode/v2/entries.ts`)
diffs that desired set against what it last wrote for the session and issues only the needed
`put`/`remove` calls. Per session it either runs in **entries mode** or, after any failure or when
the API is absent, permanently in **fallback mode** (today's `context`-hook push) — never both, so no
provider sees a block twice. V1 is unchanged.

**Tech Stack:** TypeScript, Bun, OpenCode V2 Promise plugin API (`@opencode/plugin` 2.5.1,
type-only), real `@opencode/cli@2.5.1` + Claude Code ≥ 2.1.348 for the spike.

## Scope

### In Scope

- **Spike (Task 1, first):** on real OpenCode 2.5.1, with the fake model AND with `claude-agent`,
  verify the put/update/remove lifecycle, the sync point, compaction survival and cache behaviour.
- Engine: keyed context entries (`systemEntries`), `systemBlocks` kept as their flattened view.
- V2: `EntrySync` with per-session fallback; wire into `register.ts` (sync point per spike), the
  compaction resume path (`events.ts`) and session end cleanup.
- E2E: extend `tests/e2e/opencode-v2.e2e.ts` to assert entries mode; opt-in Claude Agent E2E.
- Docs: `.sentinal/rules/sentinal-opencode-v2.md`, README note, `HCEvan/opencode-setup` README.

### Out of Scope

- OpenCode V1 (no instruction-entry API; `experimental.chat.system.transform` stays).
- Claude Code (`src/hooks/`) — unaffected.
- The `compaction` hook's own context (`compactionContext`): it shapes the summary request, which
  is per-request by nature; it stays on the hook.
- Changing *what* Sentinal says (texts are unchanged; only the delivery channel changes).

## Context for Implementer

> Write for an implementer who has never seen the codebase.

- **Read first:** `.sentinal/rules/sentinal-opencode-v2.md` (V2 adapter map, F1–F13 spike facts),
  `.sentinal/rules/sentinal-dual-target.md`, and the previous plan's spike doc
  `docs/plans/2026-12-15-opencode-2-support-spike.md`.
- **Current flow (V2):** `src/opencode/v2/register.ts:165-178` — the `context` hook calls
  `engine.systemBlocks(sessionID)` (`src/opencode/engine/context.ts:47`) plus
  `loop.takeContext(sessionID)` (post-compaction autocontinue context queued by
  `src/opencode/v2/events.ts:72-75`) and pushes each as `{type:"text"}` into `e.system`.
- **Blocks and their natural key:**

  | Block | Source | Key (slash-free) | Changes |
  | --- | --- | --- | --- |
  | Notification digest | `context.ts:62-75` (`state.notificationDigest`) | `sentinal-notifications` | computed once, re-sent every turn today → as an entry: put once, kept for the session |
  | Foreign rules | `state.foreignContext.systemBlocks()` rules part (`src/opencode/foreign-context.ts:80`) | `sentinal-rules-<hash(identity)>` | added per project |
  | Pre-edit hints | same method, drained queue | `sentinal-hints` (spike decides) | one-shot |
  | Active plan | `context.ts:82-94` | `sentinal-plan` | on status/progress change |
  | Model routing | `context.ts:97-114` | `sentinal-routing` | rarely |
  | Resume after compaction | `events.ts` queue | `sentinal-resume` | per compaction |

  `foreignContext.systemBlocks()` currently returns rules and drained hints together; Task 2 splits
  them (`rulesBlocks()` + `takeHints()`), keeping `systemBlocks()` as the V1-compatible union.
- **Instruction-entry API (from `@opencode/client` 2.5.1 types, in `node_modules`):**
  `ctx.session.instructions.entry.put({sessionID, key, value})`, `.remove({sessionID, key})`,
  `.list({sessionID})`. `key` is a **slash-free** string (server stores it as `api/<key>`), `value`
  is JSON (Sentinal sends a string), max value size `MaxValueBytes = 256 * 1024`
  (`InstructionEntryValueTooLargeError`). Entries render as `<context key="…">` blocks; updates and
  removals are announced at the next step boundary without queuing a model turn (2.2.0 release
  notes). It lives on the **experimental** session API — feature-check it.
- **Verified already (2026-12-16 probe, memory #2732):** an entry `put` from the `prompt` hook reached
  Claude Agent (`appendSystemPrompt` contained `<context key="probe">`); `context`-hook text did not.
  Probe script: `$TMPDIR/opencode/plugchk/claude-agent-probe.e2e.ts` (copy into the repo under
  `tests/e2e/` for Task 1/6; it needs `dist/sentinal` fresh: `bun run build:cli`). Claude Agent needs
  Claude Code ≥ 2.1.348 (2.1.287 fails "did not report its version"); a working 2.1.348 is at
  `$TMPDIR/opencode/cc348/node_modules/.bin/claude`. The probe runs claude through a wrapper that
  restores the real `HOME` (login/keychain) and unsets `CLAUDE_CONFIG_DIR`, which OpenCode overrides
  per request; it also waits for `claude-agent/<model>` to appear in `/api/model` before prompting —
  otherwise OpenCode silently falls back to `opencode/*-free`.
- **Gotchas:**
  - Never deliver a block both ways for one session (fallback is per session and sticky).
  - `systemBlocks()` marks notifications read and drains hints — calling it twice per step loses
    them. `systemEntries()` must be the single producer; the V1 path keeps using `systemBlocks()`.
  - V2 `setup` must never throw; every `put`/`remove` is awaited inside try/catch.
  - Subagent sessions get their own sessionID; entries are per session (decide in spike whether a
    child inherits the parent's entries).
  - No runtime `@opencode/*` import; bundle purity guard (`src/cli/target-assets.test.ts`).
  - Engine/V2 files follow the 400/600-line limit (`register.ts` is 273 lines).

## Assumptions

- A `put` issued in the `context` hook is visible in that same model request — **unverified**; the
  spike decides between "sync in the `context` hook" and "sync in `prompt` + after each step"
  (Task 1, item 2). Tasks 3, 4 depend on this.
- `remove` and value updates are announced at the next step (release notes) — verified by Task 1 —
  Tasks 3, 4 (and the hints decision) depend on this.
- Entries survive compaction (release notes) — verified by Task 1 — Task 4 depends on it.
- Entry values up to 256 KiB fit Sentinal's foreign rules (capped at 12k per project / 24k total by
  `foreign-context.ts`) — supported by `MaxValueBytes` — Task 2.
- `ctx.session.instructions` is exposed on the plugin context — supported by
  `@opencode/plugin` `SessionDomain` (`Pick<ExperimentalSessionApi, "wait" | "instructions">`) and
  the 2026-12-16 probe — Task 3.

## Testing Strategy

- **Unit:** engine `systemEntries` (keys, texts, single production of one-shot blocks);
  `EntrySync` diffing (put only on change, remove on disappearance, no-op when equal), fallback on
  missing API and on a rejected put, never both channels; `register.ts` wiring with a fake ctx.
- **Regression:** V1 `targets/opencode/plugins/sentinal.test.ts` and engine `context.test.ts` stay
  green unchanged (V1 still uses `systemBlocks`).
- **E2E:** `tests/e2e/opencode-v2.e2e.ts` (fake model) asserts the plan line arrives as a
  `<context key="…sentinal-plan">` block and NOT as a separate system part, updates after progress,
  disappears after VERIFIED. Opt-in `tests/e2e/opencode-v2-claude-agent.e2e.ts` (real login, skips
  without Claude Code ≥ 2.1.348) asserts the plan line reaches Claude Code's input.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| A put in the `context` hook lands one step late | Medium | Medium | Spike decides the sync point; fallback design syncs at `prompt` + `session.step.ended`. |
| Experimental API changes in a 2.x minor | Medium | Medium | Feature check + per-session sticky fallback to the `context` hook; E2E pins 2.5.1 and takes a version parameter. |
| Context duplicated (entry + system part) | Low | Medium | Single producer, mode per session; unit test asserts exactly one channel. |
| Stale entries after a plan finishes or session ends | Medium | Low | Diff removes vanished keys; session delete/unload removes all Sentinal keys (best-effort). |
| Extra latency: a put round-trip per change | Low | Low | Diff → only changed keys; most steps issue zero calls. |

## Pre-Mortem

_Assume this plan failed. Most likely internal reasons:_

1. **The sync point is wrong** (Tasks 3, 4) — entries arrive one step late, so the first turn of a
   session has no plan line → Trigger: Task 1 item 2 shows the first request lacks the entry, or the
   E2E's first-turn assertion fails.
2. **One-shot blocks are lost or repeated** (Task 2) — notifications/hints are drained by a second
   producer call, or re-put every step → Trigger: a unit test calling `systemEntries` twice sees the
   digest change, or the E2E sees the hint twice.
3. **Orphaned entries after a restart** (Task 3) — an old plan line keeps being shown because the
   in-memory map was empty → Trigger: spike item 11 shows entries persist and a reconcile test is
   missing or failing.
4. **Claude Agent sees entries only from the session's first request** (Task 1 item 5) — Claude Code
   is initialised once per session, so later updates never arrive → Trigger: spike shows an updated
   value absent from Claude Code's later input. Then Claude Agent coverage is limited to the initial
   snapshot; record it and keep the change (still better than nothing), documenting the limit.

## Execution Waves

**Wave 1** — spike (Task 1, alone): every later design choice depends on its verdict.
**Wave 2** — engine + sync module (parallel): Task 2 changes `src/opencode/engine/context.ts` and
`src/opencode/foreign-context.ts`; Task 3 creates `src/opencode/v2/entries.ts` against Task 2's
declared type only (`{key, text}[]`, defined in Task 3's own file). No shared files.
**Wave 3** — wiring (Task 4): `register.ts`, `events.ts`, `types.ts`.
**Wave 4** — E2E + docs (parallel): Task 5 (tests/e2e) and Task 6 (docs/rules/README) share no files.

## Goal Verification

### Truths

1. `src/opencode/v2/entries.ts` calls `instructions.entry.put` and `instructions.entry.remove`
   (grep `entry\.put` / `entry\.remove`).
2. In `tests/e2e/opencode-v2.e2e.ts`, with an IN_PROGRESS plan, the fake model's request carries
   `[Sentinal] Active plan:` inside an instruction-entry block (exact rendering per spike item 1) and
   not as a separate plugin system part.
3. After the plan's progress changes and after it is marked VERIFIED, the next request reflects the
   new state (updated value / removal notice) — exact assertion text fixed from spike item 13.
4. A unit test shows a session whose `put` rejects switches to `e.system.push` for that and every
   later turn, and never sends a block both ways.
5. The opt-in Claude Agent E2E shows `[Sentinal] Active plan:` in Claude Code's input (skips with a
   reason when Claude Code < 2.1.348 or not logged in).
6. `targets/opencode/plugins/sentinal.test.ts` and `src/opencode/engine/context.test.ts` pass
   unchanged (V1 behaviour intact).

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md` | Lifecycle verdict | — |
| `src/opencode/engine/context.ts` | Keyed context | `systemEntries`, `systemBlocks`, `ENTRY_KEYS` |
| `src/opencode/v2/entries.ts` | Diffing sync + fallback | `createEntrySync`, `EntrySync` |
| `src/opencode/v2/register.ts` | Wiring | `registerSentinal` |
| `tests/e2e/opencode-v2-claude-agent.e2e.ts` | Opt-in Claude Agent check | — |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `src/opencode/v2/register.ts` | `entries.ts` | sync per session | `createEntrySync` |
| `src/opencode/v2/entries.ts` | OpenCode V2 | experimental API | `instructions\??\.entry` |
| `src/opencode/v2/register.ts` | engine | keyed producer | `systemEntries` |
| `src/opencode/v2/events.ts` | `entries.ts` | resume + cleanup | `sentinal-resume\|removeAll` |

## Progress Tracking

- [x] Task 1: Spike the instruction-entry lifecycle on OpenCode 2.5.1 + Claude Agent (Wave 1)
- [x] Task 2: Engine keyed context entries (Wave 2)
- [x] Task 3: V2 EntrySync with per-session fallback (Wave 2)
- [x] Task 4: Wire entries into the V2 adapter (Wave 3)
- [x] Task 5: E2E — fake model + opt-in Claude Agent (Wave 4)
- [x] Task 6: Docs, rules and opencode-setup README (Wave 4)

**Total Tasks:** 6 | **Completed:** 6 | **Remaining:** 0

## Spike Decisions (Task 1 — binding for Tasks 3–5)

From `docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md` ("Decisions for Tasks 3–5"),
which overrides any earlier text in Tasks 3–5 that disagrees:

1. **Sync points:** the `prompt` hook (every turn, subagents too — first sync of a session MUST run
   here, incl. the reconcile `list`) and `tool.execute.after` (completed and error). NOT the
   `context` hook (OpenCode snapshots entries at step start, before it — one step late). The
   `context` hook only pushes `pending` fallback texts.
2. **Hints → entry `sentinal-hints`:** put at the `execute.after` sync of the tool whose
   `execute.before` queued them; remove at the next sync that runs after that request was sent. Never
   put and remove in one sync window. E2E: the hint appears in exactly one `<system-update>`
   announcement.
3. **Resume → entry `sentinal-resume`, put from the V2 `compaction` hook** (not the
   `compaction.ended` event — one step late). Remove at the first regular sync after a
   `session.step.started` observed after `session.compaction.ended` for that session. Fallback
   sessions keep `takeContext`.
4. **Subagents:** sync like any session (children start with no entries).
5. **Reconcile:** first sync per session per process calls `entry.list` (keys returned without
   `api/`) and seeds every `sentinal-*` key.
6. **Keys** match `^[a-z0-9][a-z0-9._-]*$`; validate before calling. Value size: `JSON.stringify`
   bytes ≤ 262 144.
7. **Errors:** `SchemaError` / `InstructionEntryValueTooLargeError` / any other rejection → session
   fallback; `Session.NotFoundError` → `forget` the session only.
8. **E2E text:** Truth 2 — system text contains `<context key="sentinal-plan">\n[Sentinal] Active plan: `
   and `[Sentinal] Active plan:` exactly once; Truth 3a — next turn's user text contains
   `The context under "sentinal-plan" changed and supersedes the previous value:`; Truth 3b — after
   VERIFIED, `The context under "sentinal-plan" no longer applies. Disregard it.` Join text over all
   user-role messages. Never assert the old line disappeared (the system prompt keeps it until a
   compaction).
9. **Cost note:** every change adds a notice to history — only re-put on real change, keep
   `sentinal-plan` short.

## Implementation Tasks

### Task 1: Spike the instruction-entry lifecycle on OpenCode 2.5.1 + Claude Agent

**Objective:** Replace every unverified assumption with observed behaviour, record a verdict, and fix
the sync point and the hints decision before any product code is written.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md` (verdict table)
- Create: `src/opencode/__fixtures__/v2/instruction-entries.json` (redacted captured payloads)
- Throwaway (not committed): probe plugin + driver under `$TMPDIR`, based on
  `$TMPDIR/opencode/plugchk/claude-agent-probe.e2e.ts` and the E2E harness
  `tests/e2e/harness/opencode-v2.ts` (fake model records request bodies).

**Key Decisions / Notes:**

- Probe plugin: puts/updates/removes entries from `prompt`, `context`, `experimental.idle` and on
  `session.step.ended`/`session.execution.succeeded` events; logs every call's success/error and
  `entry.list` results. Use unique tokens per variant so the recorded requests show which call
  landed when.
- Verify, as verdict rows (✅/❌ + evidence), with the **fake model** (request bodies recorded) and
  then with **`claude-agent/haiku`** (Claude Code stdin captured by the wrapper):
  1. Where an entry appears in the request (system part? which message? exact `<context key="…">`
     format; key shown as `api/<key>` or `<key>`?).
  2. **Sync point:** a `put` inside the `context` hook — present in *that* request, or only the next?
     A `put` in the `prompt` hook — present in the first request?
  3. Update (put same key, new value) mid-session: when does the new value appear; is the old value
     still in history (announcement vs replacement)?
  4. `remove`: when does it disappear; does the model get a "removed" notice?
  5. Claude Agent: are later updates/removals delivered (Claude Code initialised once per session —
     Pre-Mortem 3), or only the first snapshot?
  6. Compaction (manual `POST /compact` and auto): entries still present afterwards?
  7. Subagent child sessions: inherit the parent's entries or start empty?
  8. Prompt-cache effect: with the fake model, does an entry update change earlier request bytes
     (system prefix) — compare consecutive request bodies; with Claude Agent, compare
     `cache_read_input_tokens` across turns before/after an update (best-effort).
  9. Errors: oversized value (> 256 KiB), key with `/`, removing a missing key, put on a deleted
     session — error shapes (for the fallback logic).
  10. Hints decision: can a one-shot entry be put and removed so it is seen exactly once?
  11. **Persistence across restarts:** stop and restart `opencode serve` (same data dir); does
      `entry.list` for an existing session return the entries put by the previous process, and are
      they still sent to the model? (Decides the reconcile-on-first-sync rule in Task 3.)
  12. **Resume timing:** after auto-compaction (`session.compaction.ended` `reason:"auto"`), does a
      `put` issued from the event handler land before the continued turn's next request? Which event
      or hook marks "the next step ended" for removing a one-shot entry (`session.step.ended`?).
  13. **History visibility:** after an update/remove, does the old value stay visible in later
      requests (as an announcement in history) — i.e. what exact text should the E2E assert on?
- **Durable spike assets:** copy the probe into the repo as `tests/e2e/claude-agent-probe.e2e.ts`
  (manual, not in any script) and record in the spike doc how to get a working Claude Code
  (`npm install --prefix <dir> @anthropic-ai/claude-code@2.1.348`) — `$TMPDIR` is cleared by macOS.
- Real escape check (`snapshotRealDirs`/`assertNoRealEscape`); delete `~/.claude/projects/*sentinal-e2e*`
  transcript folders the claude-agent runs create (Claude Code writes them to the real home).
- If item 2 shows the `context` hook is too late, the plan's sync point becomes: `prompt` hook (first
  request) + after each step (`session.step.ended` event, owned sessions) — record this as an edit to
  Tasks 3/4 before Wave 2.

**Definition of Done:**

- [ ] Verdict lists items 1–10 with evidence and fixture paths
- [ ] Sync point, hints, resume and subagent decisions, and the exact E2E assertion text (Truths 2–3), written into Tasks 3–5 of this plan (edited by the orchestrator)
- [ ] Real config/home unchanged apart from removed probe transcripts

**Verify:**

- `rg -c "✅|❌|⚠️" docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md`

### Task 2: Engine keyed context entries

**Objective:** Produce Sentinal's standing context as keyed entries from one producer, keeping the
V1 `systemBlocks` output identical.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify: `src/opencode/engine/context.ts` — add `ENTRY_KEYS`, `systemEntries(deps, sessionID):
  Promise<{key: string; text: string}[]>`; `systemBlocks` becomes `systemEntries(...).map(e => e.text)`
  (same order, same texts)
- Modify: `src/opencode/foreign-context.ts` — split into `rulesBlocks(): {identity, text}[]` and
  `takeHints(): string[]`; keep `systemBlocks()` as the union (V1 unchanged)
- Modify: `src/opencode/engine/engine.ts` — expose `engine.systemEntries(id)`
- Test: `src/opencode/engine/context.test.ts`, `src/opencode/foreign-context.test.ts`,
  `src/opencode/engine/engine.test.ts`

**Key Decisions / Notes:**

- Keys: `sentinal-notifications`, `sentinal-rules-<first 12 hex of sha1(identity)>`, `sentinal-hints`,
  `sentinal-plan`, `sentinal-routing` (slash-free). `sentinal-resume` is owned by the V2 adapter.
- One-shot semantics stay in the engine: notifications marked read once (digest re-emitted every call,
  as today); hints drained once.
- Existing `context.test.ts` assertions on `systemBlocks` must pass unchanged.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] `systemEntries` returns stable keys and the same texts/order `systemBlocks` returned before (test)
- [ ] Calling `systemEntries` twice returns the digest both times but hints only once (test)

**Verify:**

- `bun test src/opencode/engine/ src/opencode/foreign-context.test.ts targets/opencode/plugins/`

### Task 3: V2 EntrySync with per-session fallback

**Objective:** A small module that keeps a session's Sentinal instruction entries equal to the desired
set with minimal calls, and falls back per session to the `context` hook when the API is unusable.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/opencode/v2/entries.ts` — `createEntrySync(ctx)` → `{ sync(sessionID, entries):
  Promise<"entries" | "fallback">, mode(sessionID), removeAll(sessionID), forget(sessionID) }`
- Test: `src/opencode/v2/entries.test.ts`

**Key Decisions / Notes:**

- Declares its own input type `{key: string; text: string}[]` (no import from Task 2's file).
- State per session: `Map<key, text>` last written + mode. `sync` puts changed/new keys and removes
  vanished ones. Ownership = the `sentinal-` key prefix; other plugins' entries are never touched.
- **Reconcile on first sync** (review must_fix): the first `sync` for a session calls `entry.list`
  and seeds the map with every existing `sentinal-*` key, so entries written by an earlier process
  (restart, resumed session, another instance) are updated or removed rather than orphaned. If
  `list` fails → fallback (below). Spike item 11 confirms persistence.
- **Channel rule — per block, not per session:** `sync` returns the entries it delivered plus the
  `pending` texts the caller must push via the `context` hook: everything in fallback mode, plus any
  block the spike rules out of entries (hints, and resume context if item 12 shows a race). A given
  block's text is never delivered both ways in one turn (test).
- Fallback triggers: `ctx.session.instructions?.entry?.put` missing (decided once per instance), or
  any `list`/`put`/`remove` rejects → session mode `fallback` forever; every block is returned as
  `pending`. On the switch, best-effort `remove` of keys already written. **If that cleanup also
  fails**, the session does NOT push those keys' blocks through the hook (the stale entry already
  carries a version of them; duplicates are worse) except the plan line, which is pushed with the
  suffix ` (current — supersedes any earlier Sentinal plan entry)`; the failure is logged once.
  Tests cover: put fails + remove succeeds; put fails + remove fails.
- Values are plain strings; reject (→ fallback) above 256 KiB without calling the API.
- Bounded state (reuse the registry's LRU via `forget` on eviction/delete).
- Exact sync point, update semantics and hints handling: per Task 1 verdict.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors
- [ ] Equal desired sets → zero calls; one changed key → exactly one `put`; vanished key → one `remove` (tests)
- [ ] Missing API → all blocks `pending`, no calls; a rejected `put` → session switches to fallback and stays (tests)
- [ ] First sync seeds from `entry.list`: a stale `sentinal-plan` written "by another process" is updated, a stale `sentinal-routing` no longer desired is removed, a non-Sentinal key is untouched (tests)
- [ ] Fallback switch with a failing cleanup `remove` never yields the same block via entry and hook in one turn (test)

**Verify:**

- `bun test src/opencode/v2/entries.test.ts`

### Task 4: Wire entries into the V2 adapter

**Objective:** The V2 adapter delivers standing context via `EntrySync`, with the `context` hook as
the per-session fallback, and cleans entries up.
**Dependencies:** Tasks 2, 3
**Wave:** 3

**Files:**

- Modify: `src/opencode/v2/register.ts` — sync in `prompt` + `tool.execute.after` (Spike Decision 1); `context` hook pushes only `pending`; `compaction` hook puts `sentinal-resume` (Decision 3)
- Modify: `src/opencode/v2/events.ts` — subscribe to `session.step.started` for owned sessions to arm the `sentinal-resume` removal (Decision 3); fallback sessions keep `takeContext`; `session.deleted` → `forget`
- Modify: `src/opencode/v2/types.ts` — add `instructions` to the `session` subset type
- Test: `src/opencode/v2/register.test.ts`, `src/opencode/v2/events` tests (inside register.test.ts)

**Key Decisions / Notes:**

- Exactly one channel **per block** per turn: entries for what `sync` delivered, `e.system.push`
  for its `pending` texts (assert in tests, including an entries-mode session whose hints stay on
  the hook).
- **Subagents** (spike item 7): if children inherit the parent's entries, skip `sync` for sessions
  with `isSubagent` (they already see the parent's context); if not, sync them like any session.
- **Resume context** (spike item 12): `sentinal-resume` entry put from `compaction.ended` and removed
  on the step boundary the spike identified — only if the put lands before the continued turn's
  request; otherwise it stays on the hook as `pending` (today's `takeContext` path).
- Unload cleanup: `removeAll` for owned sessions is best-effort and bounded (no hang on unload).
- `register.ts` stays < 400 lines; move helpers into `entries.ts` if needed.

**Definition of Done:**

- [ ] All tests pass; no diagnostics errors; `bun run typecheck:plugin` clean
- [ ] With a fake ctx exposing `instructions.entry`, the `prompt` hook puts `sentinal-plan` and the `context` hook pushes no Sentinal system parts (test)
- [ ] With a fake ctx without it, behaviour equals today's (blocks pushed) (test)
- [ ] After `compaction.ended`, the resume context arrives as `sentinal-resume` (test)

**Verify:**

- `bun test src/opencode/v2/ src/opencode/engine/ targets/opencode/plugins/ && bun run typecheck:plugin`

### Task 5: E2E — fake model + opt-in Claude Agent

**Objective:** Prove the change on real OpenCode 2.5.1, including Claude Agent.
**Dependencies:** Task 4
**Wave:** 4

**Files:**

- Modify: `tests/e2e/opencode-v2.e2e.ts` — replace the `[Sentinal] Active plan:` system-text
  assertion with the entry assertions of Truths 2–3 (update after a progress change; gone after VERIFIED)
- Create: `tests/e2e/opencode-v2-claude-agent.e2e.ts` — opt-in (`SENTINAL_E2E_CLAUDE_AGENT=1`),
  skips with a reason when Claude Code < 2.1.348 / not logged in; real-`HOME` claude wrapper; waits for
  `claude-agent/<model>`; asserts the plan entry in Claude Code's input; removes its
  `~/.claude/projects/*sentinal-e2e*` transcript folders in `afterAll`
- Modify: `tests/e2e/harness/opencode-v2.ts` only if helpers are shared

**Key Decisions / Notes:**

- Use `claude-agent/haiku`; keep prompts minimal (cost).
- Not added to the default `e2e` script (needs a real login); documented in the rules file.

**Definition of Done:**

- [ ] `bun run build:cli && bun test ./tests/e2e/opencode-v2.e2e.ts` passes
- [ ] `SENTINAL_E2E_CLAUDE_AGENT=1 bun test ./tests/e2e/opencode-v2-claude-agent.e2e.ts` passes locally (with Claude Code ≥ 2.1.348)
- [ ] Real-escape check passes; no leftover transcript folders

**Verify:**

- `bun test ./tests/e2e/opencode-v2.e2e.ts`

### Task 6: Docs, rules and opencode-setup README

**Objective:** Document the delivery change, the Claude Agent coverage and the remaining limits.
**Dependencies:** Task 4
**Wave:** 4

**Files:**

- Modify: `.sentinal/rules/sentinal-opencode-v2.md` — new "Instruction entries" section (keys,
  sync point, fallback, spike IDs), hook-mapping table row
- Modify: `README.md` — OpenCode 2 section: context via instruction entries; works with Claude Agent
- External: `HCEvan/opencode-setup` README — Claude Agent row "plugin context-hook text dropped" →
  "Sentinal ≥ <next version> uses instruction entries — context reaches Claude Agent"; recommendation
  simplified (no anthropic-auth alternative needed)

**Key Decisions / Notes:**

- `.sentinal/rules/` only, never `targets/*/rules/`.
- The opencode-setup change is pushed after the Sentinal release that ships this.

**Definition of Done:**

- [ ] `rg -n "instruction entr" .sentinal/rules/sentinal-opencode-v2.md README.md` matches
- [ ] `bunx prettier --check` clean on touched markdown

**Verify:**

- `bunx prettier --check .sentinal/rules/sentinal-opencode-v2.md README.md`

## Verification (2026-12-16)

- spec-reviewer: 1 must_fix (fixed: a fallback session with stale entries kept the stale-entry rule
  only on the switch turn — `contextTexts` now applies `entries.fallbackTexts` every turn via
  `entries.hasStale`; test runs two later turns), 1 should_fix (fixed: fallback is sticky across LRU
  eviction — `evictedFallback` in `entries.ts`; test), 2 suggestions (fixed: `compaction.ended`
  arriving while the resume put is queued — claimed synchronously, `endedEarly` arms removal; test.
  Not fixed: after a fallback switch in a turn's last tool call, the leftover texts arrive one step
  later — self-corrects on the next turn).
- Gates: typecheck, typecheck:plugin, lint, format:check clean; `bun test` 5058 pass / 0 fail;
  `bun test ./tests/e2e/opencode-v2.e2e.ts` 9 pass (real OpenCode 2.5.1); opt-in Claude Agent E2E
  2 pass with a real login (Claude Code 2.1.348).
- Truths 1–6 verified.
- Not verified: OpenCode 2.x versions other than 2.5.1; a long real session's token growth from
  update notices (by design only on real change).
