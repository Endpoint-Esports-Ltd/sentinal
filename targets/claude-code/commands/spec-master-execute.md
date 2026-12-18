---
description: Master plan execution - orchestrate wave-based parallel child plan execution
argument-hint: "<path/to/master-plan.md>"
user-invocable: false
model: sonnet
---

# /spec-master-execute - Master Plan Execution

**Thin orchestrator** that executes a master plan's child phases in wave order, spawning subagents per child plan within each wave for parallel execution. Never does implementation work itself.

**Input:** Approved master plan file (`Type: Master`, `Approved: Yes`)
**Output:** All child plans VERIFIED, master plan status → COMPLETE
**Next:** Chain to `spec-verify` for master plan verification

---

## ⛔ Critical Constraints

- **Thin orchestrator only** — spawn subagents, track progress, never implement
- **Wave ordering is strict** — Wave N+1 starts only after ALL Wave N plans are VERIFIED
- **Resumable** — re-running skips VERIFIED child plans automatically
- **Plan file is source of truth** — re-read after auto-compaction
- **Never stop mid-wave** — complete the current wave before pausing
- **Orca Mode never deletes an Orca worktree through Sentinal** — adopted worktrees are released, and only `orca_remove_worktree` removes them

---

## Step 0: Choose the Execution Mode

First read your own Orca terminal handle with the shell tool: `echo $ORCA_TERMINAL_HANDLE`. If it
prints one, pass it as `coordinator_handle` to `orca_status` and to **every** later `orca_*` call
(`orca_dispatch`, `orca_start`, `orca_wait`, `orca_ack`, `orca_reply`, `orca_rebind`, `orca_stop`,
`orca_abandon`, `orca_release`, `orca_remove_worktree`). On OpenCode 2 the MCP server is spawned by a
shared background service and carries the handle of whichever terminal started it. Without your
handle, Runs bind to that other terminal and its session receives your workers' questions and
`worker_done` reports.

Call `orca_status({ scope: "master", agent: "<worker agent>", plan_path: "<master-plan-path>", coordinator_handle })`.
The worker agent is the coordinator's own: `claude` on Claude Code, `opencode` on OpenCode
(a plan may override it).

- **`mode: "subagents"`** — continue with Step 1 and spawn subagents exactly as described below.
  Say the one-line `reason` so the user knows why Orca was not used.
- **`mode: "orca"`** — continue with Step 1, but run each wave with **Orca Mode** (Step 3). The
  reply also reports the worker agent's login: if `auth.ok` is false, tell the user (e.g. "run
  `/login`, or use the `opencode` agent") and fall back to subagents rather than start workers that
  will stall.
- **`detection.handleMismatch: true`** — tell the user that this MCP server's handle
  (`detection.serverHandle`) is stale and that yours is used. Keep passing `coordinator_handle`.

The mode is decided once per run. The master plan header `Orchestration: orca|subagents` and the
`SENTINAL_ORCHESTRATION` setting (`auto` | `orca` | `subagents`) control it; `auto` uses Orca only
when this session runs inside an Orca terminal.

---

## Step 1: Read Master Plan & Set Active Status

1. **Read the master plan** — parse `## Phases` section
2. **Set status:** Use `spec_register` MCP tool with `status: "IN_PROGRESS"`
3. **Parse phases:** Extract child plan paths, wave assignments, and current status
4. **Report state:** "Master plan has N phases across M waves. K already verified."

### Phase Parsing

The `## Phases` section uses a table format:

```markdown
| Phase | Wave | Title       | Objective            | Dependencies |
| ----- | ---- | ----------- | -------------------- | ------------ |
| 1     | 1    | Data Models | Core database schema | None         |
| 2     | 1    | Auth System | JWT auth + sessions  | None         |
| 3     | 2    | API Layer   | REST endpoints       | Phases 1, 2  |
```

Map phase numbers to child plan files: `docs/plans/YYYY-MM-DD-<master-slug>-phase-N.md`

The `## Progress Tracking` section tracks completion:

```markdown
- [x] Phase 1: Data Models (Wave 1) — VERIFIED
- [ ] Phase 2: Auth System (Wave 1) — IN_PROGRESS
- [ ] Phase 3: API Layer (Wave 2) — PENDING
```

---

## Step 2: Pre-Flight Checks

For each child plan:

1. **File exists:** Verify the child plan `.md` file exists
2. **Has tasks:** Check if the child plan has `## Implementation Tasks` (not just a stub)
3. **Not a stub:** If child plan only has `> Awaiting detailed planning...`, it needs planning first
4. **Foreign phase:** a child plan with a `Repo:` header changes another repo — run the
   **Foreign Phases** pre-flight below before its wave starts

**If any child plan is a stub (no tasks):**

- Report: "Phase N needs planning. Run `/spec <child-plan.md>` to plan it first."
- Ask user: "Plan all stub phases now?" → If yes, sequentially invoke `spec-plan` for each stub
- Do NOT proceed to wave execution until all child plans have tasks

---

## Step 3: Wave Execution

```
FOR each wave (1, 2, 3, ...):
  1. Collect child plans in this wave that are NOT yet VERIFIED
  2. IF none remaining → skip wave (already complete)
  3. Report: "Starting Wave N: [phase list]"
  4. FOR each child plan in the wave (PARALLEL):
     → Spawn subagent to execute the child plan
  5. Wait for ALL subagents in this wave to complete
  6. Check results:
     - All VERIFIED → update master plan checkboxes, proceed to next wave
     - Any FAILED → report failure, ask user how to proceed
  7. Update master plan `## Progress Tracking` checkboxes
```

### Spawning Subagents

For each child plan in the current wave, spawn an Agent with worktree isolation:

```
Agent(
  description="Execute Phase N: <title>",
  isolation="worktree",
  prompt="""
  Execute the spec workflow for this child plan.

  **Plan file:** <child-plan-path>
  **Master plan:** <master-plan-path>

  1. Read the plan file
  2. If Status is PENDING + Approved: Yes → run /spec <child-plan-path> (implements + verifies)
  3. If Status is IN_PROGRESS → resume /spec <child-plan-path>
  4. If Status is COMPLETE → run verification only
  5. If Status is VERIFIED → report done, no work needed

  The child plan should end at Status: VERIFIED when all tasks pass verification.
  Run verification in full (never skip its code review), so <child-plan>.spec-review.json is written.
  Report the final status when done.
  """
)
```

**Spawn all Agents for a wave in a single message** to enable parallel execution. Each Agent gets its own worktree, ensuring phases don't interfere with each other.

### Orca Mode

Each child plan runs as a supervised **Orca worker** in its own Orca worktree, which Sentinal
adopts. You coordinate through the `orca_*` and `worktree_*` MCP tools; never call the `orca` CLI
for lifecycle steps yourself. The tools wrap the lifecycle and enforce its safety rules in code.
Every `orca_*` call below also takes `coordinator_handle` (Step 0); it is omitted from the examples
for brevity, never from the calls.
For any Orca step they do not wrap, load Orca's version-matched guide with
`orca skills get orchestration` (and `--reference recovery-and-cleanup` for a failed, stopped or
uncertain attempt). The `orca` binary serves that guide itself, so it needs no installed skill.

**Per wave:**

1. **Commit your own edits first.** Child phases merge into the branch this session has checked
   out, and a merge is refused while that checkout has uncommitted tracked changes (the master
   plan's checkboxes, for example). Commit them before each wave's merges.
2. **Dispatch.** `orca_dispatch({ objective, agent, tasks })` with one task per child plan:
   `key` = the phase, `title` = the phase title, `worktree: "prepare-child"`,
   `name: "spec-<child-plan-slug>"`, `base_branch` = this session's branch, `deps` = the task keys
   (or ids) of the phases this one depends on. For a **foreign phase** (child plan with `Repo:`)
   also pass `repo: <absolute path of that repo>` and `base_branch: <its Base:, else the branch
checked out in its main checkout>`: the worktree is created in that repo, with no lineage
   (**Foreign Phases** below). The `spec` text must be self-contained and follow Orca's Task-spec
   contract:

   ```
   Target: this worktree only; child plan <child-plan-path> (Phase N of master plan
   <master-plan-path>).
   Change: run the spec workflow for the child plan. PENDING + Approved: Yes or IN_PROGRESS →
   run /spec <child-plan-path> to completion; COMPLETE → run verification only; VERIFIED →
   nothing to do. Run verification in full — never skip its code review — and commit the plan
   file together with its `.spec-review.json`.
   Constraints: work only in this worktree; commit your work on this branch; do not merge,
   push, or edit the master plan. Questions: use your preamble's `ask` command, never a local
   question prompt.
   Ownership: this worktree and its branch.
   Observable acceptance: the child plan file reads Status: VERIFIED and its
   `.spec-review.json` exists. Report completion through
   your Orca preamble: succeeded only when the plan reads VERIFIED, otherwise failed with the
   plan's Status and the blocker; list the files you changed.
   ```

   The reply returns each task's `task_id` and the prepared worktree `path`; nothing is started yet.

3. **Adopt.** For each prepared worktree: `worktree_ensure({ plan_slug: "<child-plan-slug>",
path, base: <this session's branch>, owner: "external" })`. This gives it a slot, seeds its
   config and runs the project's `setup` (dependency install). Report any setup warning.
   Sentinal holds at most 5 worktrees at once (`SENTINAL_WORKTREE_MAX_ACTIVE` raises it), so a
   wave with more phases than that is adopted in batches. For a foreign phase pass
   `project: <repo>` and `base: <its base>`, then copy and commit its plan (**Foreign Phases**,
   F2–F3) before starting it.
4. **Start.** `orca_start({ task_id, worktree: { path }, agent })` for each task. If it returns
   `pending`, call it again with the same `request_id`; if `blocked`, its dependencies are still
   running — start it once they settle; if `refused` or `failed`, treat the phase as failed.
   `delivery_confirmed: false` is normal for agents whose delivery Orca cannot observe
   (OpenCode); a brief that never landed shows up later as a `never-started` stall. For
   OpenCode, `orca_start` pre-warms the worker (`start_path: "prewarmed"`): it starts the agent
   in its own terminal and hands Orca the brief only once the agent's input box is drawn, which
   avoids the known cold-start drop (Orca #22580, OpenCode #42915).
   `SENTINAL_ORCA_PREWARM_AGENTS=none` turns this off. Pre-warmed OpenCode workers can read the
   coordinator's checkout and the main checkout without a permission prompt (read-only: edits
   there are denied; extra paths via `SENTINAL_ORCA_WORKER_ALLOW_DIRS`, `none` to turn it off). A
   worker that wasn't pre-warmed (the `--agent` fallback, `new-child`, other agents,
   `SENTINAL_ORCA_PREWARM_AGENTS=none`, Windows) may still ask; the user approves it in that
   worker's tab.
5. **Wait.** Loop `orca_wait({ run_id })` (it returns within ~50 s; a timeout is a checkpoint, not
   a failure). For each `worker_done` that is not marked `replayed` (a replayed one was
   already settled — Orca re-sends a batch until it is acked; skip it):
   - Read the **child plan file**. Only `Status: VERIFIED` counts, whatever the report says.
     Also check that `docs/plans/<child-plan-slug>.spec-review.json` exists in the phase's
     worktree (skip this when `SENTINAL_SPEC_REVIEWER_ENABLED=false`): without it the worker
     skipped the code review, so treat the phase as failed (below) instead of merging.
   - If both hold: `worktree_sync({ plan_slug })` squash-merges the phase into this session's
     branch and releases the adopted worktree; then `orca_release({ dispatch_id })` and
     `orca_remove_worktree({ path })`. (`worktree_abandon` is only for a skipped or stopped
     phase — after a merge it has nothing left to release.) For a foreign phase read the COPY
     (the seed's `Location:`) and merge with `worktree_sync({ plan_slug, project: <repo> })`,
     then update the seed (**Foreign Phases**, F4).
   - Otherwise treat it as a failed phase (below).
   - A `question` message: answer it with `orca_reply({ run_id, message_id, body })` (ask the user
     if you cannot answer), before the worker's `ask` times out.
     Then `orca_ack({ delivery_id })` before the next `orca_wait` (an un-acked batch is re-sent). Start
     any task that has become ready.
6. **Stalls.** `orca_wait` reports a stall only on positive evidence, each with an `evidence_id`:
   - **`never-started`** (the brief never reached the agent: its empty home screen is still showing,
     with no heartbeat, minutes after dispatch). The worker has done no work, so recover without
     asking, **once per task**: `orca_stop({ dispatch_id, evidence_id })`, then
     `orca_start({ task_id, worktree: { path }, agent, retry_of: <stopped dispatch_id> })`, which
     starts a replacement with a fresh capability. A second `never-started` stall on the same task
     is a failed phase.
   - **Any other stall** (the agent exited, hit a login error, or went idle without reporting):
     `orca_stop({ dispatch_id, evidence_id })`, then handle it as a failed phase and ask the user.
   - ⛔ Never resend a brief by hand with `orca orchestration dispatch-show --preamble` or
     `orca terminal send`: the regenerated preamble omits the dispatch capability, so that worker
     can never report and the dispatch never settles.
   - If `orca_stop` answers **`stop_unknown`** (Orca could not prove the stop, e.g. it considers the
     terminal taken over), a retry is refused until the attempt is fenced: ask the user, then
     `orca_abandon({ dispatch_id })` (refused unless Orca itself reports `stop_unknown`), then
     `orca_start({ …, retry_of: <that dispatch_id> })`.
   - Never stop, release or remove a worker on anything weaker than a reported stall.
   - **`attention` entries are never stalls** — they carry no `evidence_id`, and `orca_stop`
     refuses them. `never-started-unverifiable` means the brief was probably dropped (the agent's
     empty home screen on its own live terminal, no heartbeat, minutes after dispatch), but Orca
     cannot confirm the agent is running, and Orca's guide forbids stopping, abandoning or retrying
     an `unverifiable` worker. Tell the user, with the evidence, and let them decide; do not stop,
     abandon or retry it yourself. Suggest: close ONLY that worker's terminal tab in the Orca UI — not with `orca terminal close`, whose release
     never settles, and not Orca's stop, which can delete the worktree — then tell you; once Orca reports the task ready again,
     `orca_start({ task_id, worktree: { path }, agent })` starts it again (a `retry_of` is skipped
     automatically). Report any other attention entry (`orca-attention`) to the user together
     with Orca's next action.
7. **Terminals.** `orca_wait` lists `reclaimable` dispatches — settled workers whose terminal still
   awaits `orca_release`. Release each once its `worker_done` is processed; any release answer,
   `retained` included, clears it. A failed start's leftover terminal is reported by `orca_start`,
   never closed by hand.
8. The wave is done when every task in it has settled and nothing is `reclaimable` (if a wait
   reports `reclaimable_unknown`, wait again before deciding); update
   progress (Step 4) and continue.

**Resuming** in a new session: a Run is bound to the terminal that created it. Pass the Run's
id (`run_id`, from the earlier `orca_dispatch` reply) to `orca_dispatch` to bind it to this
terminal before waiting on it; otherwise `orca_wait` reports `consumer_fenced`. After an Orca
restart the Run may still be bound to the old terminal: `orca_wait` then reports
`consumer_fenced`. First make sure that call passed your `coordinator_handle`: without it, the
fence may only mean this MCP server carries another terminal's handle (OpenCode 2). If it did, call
`orca_rebind({ run_id, coordinator_handle })`; it refuses if another live coordinator holds the Run.
Never call `orca_rebind` without your handle.

**On Skip or Stop** for a failed phase, still release its worktree through Sentinal
(`worktree_abandon`) before `orca_remove_worktree`, so no slot stays reserved. On Retry, dispatch
the phase again (a new task) into the same prepared worktree with `worktree: { path }`. For a
foreign phase pass `project: <repo>` to `worktree_abandon`, then set the seed's `Status: CANCELLED`
and commit it.

### Foreign Phases (another repo)

A child plan with `Repo:` (an absolute path, a path relative to this repo, or a
`.sentinal/related.json` name) changes **another repo**. The file in this repo's `docs/plans/` is
its **seed**; the phase runs in a worktree of that repo, on a **copy** of the seed, and the copy is
what gets verified and merged there. Orca is the recommended path: a worker started in the foreign
worktree has that repo as its working directory — its rules, memory and TDD scoping — and needs no
extra directory permissions.

**Pre-flight (both modes), before the phase's wave:**

- Resolve `Repo:` to an absolute path (a `related.json` name → its `path`; a relative path →
  against this repo's root). It must be an existing git repo.
- Its base is `Base:`, else the branch checked out in its main checkout
  (`git -C <repo> branch --show-current`).
- ⛔ The merge lands in **the user's checkout of that repo**: `worktree_sync` merges in the
  checkout holding the base branch, else the repo's main checkout, and refuses a dirty one
  (`DIRTY_MAIN_CHECKOUT`). Check `git -C <repo> status --porcelain` is clean and the base exists,
  and tell the user before the wave starts.
- Orca Mode only: the repo must be in `orca repo list`. If it is not, stop and ask the user to run
  `orca repo add --path <repo>` — never run it yourself (it changes their Orca setup, and Orca has
  no command to undo it). `orca_dispatch` answers `repo_not_registered` with the same command.

**Per foreign phase:**

- **F1 — Worktree.** Orca: `orca_dispatch` with `repo:` and `base_branch:` (above), then
  `worktree_ensure({ plan_slug, path, base, owner: "external", project: <repo> })`. Subagents:
  `worktree_create({ plan_slug, project: <repo>, base_branch: <its base> })`.
- **F2 — Copy.** Copy the seed to `<worktree>/docs/plans/<same file>` and add
  `Master: <this master plan's path relative to this repo's root>` (e.g.
  `docs/plans/2026-11-05-x.md`) after `Parent:`. Commit it **in the phase worktree**:
  `git -C <worktree> add docs/plans/<file> && git -C <worktree> commit -m "docs(spec): add <slug> plan"`
  — `worktree_sync` merges only commits, so an uncommitted copy never reaches the repo.
- **F3 — Location.** Write `Location: <absolute path of the copy>` into the seed and commit the
  seed **here, immediately** (every seed rewrite is committed at once: a dirty checkout blocks the
  next same-repo merge). Brief the worker with the COPY's path as the plan file, and add to its
  Constraints: "commit your plan file and its `.spec-review.json` with your work".
- **F4 — After the merge.** Once the copy reads VERIFIED and its merge succeeded
  (`worktree_sync` with `project: <repo>`), set the seed's `Location:` to `docs/plans/<file>`
  (relative to `Repo:`) and its `Status:` to the copy's, and commit. Then release / abandon (`project: <repo>`) / remove
  as for any phase.

**Subagents (no Orca).** Run the phase **without worktree isolation of this repo** — the worktree
already exists in the other repo. Claude Code: a plain `Agent` subagent, never
`isolation="worktree"` (that would create a worktree of THIS repo). OpenCode: `spec-task`. Brief it
with the worktree path and the copy's path, and tell it to use absolute paths and run every
command as `cd <worktree> && …`. Sentinal keys its memory and TDD state to the repo that owns each
edited file, so the work stays scoped to that repo.

⚠️ **Permissions (subagents only).** Editing outside this session's directory prompts: OpenCode's
`external_directory` ("Allow always" lasts one session) and Claude Code's working-directory rule.
Say so up front, and suggest the durable fix: OpenCode
`"permission": {"external_directory": {"<repo>/**": "allow"}}` in the project's `opencode.json`;
Claude Code `--add-dir <repo>` or `permissions.additionalDirectories`.

`spec_master_audit` follows the seed's `Location:` (absolute, or relative to `Repo:`), reads the
status there, requires the copy's `Parent:` to name this master, and reports the repo per child.
A VERIFIED seed without `Location:`, a missing copy, a wrong `Parent:`, or a seed whose status
differs from its copy's is a finding. The master's phase table shows the repo for humans only.

### Failure Handling

If a child plan fails (verification rejects, or subagent reports errors):

1. Read the child plan to understand what failed
2. **Recall (Memory):** Run `memory_search` for prior occurrences of this failure/phase pattern — a past session may have hit and resolved it, which can inform the retry/skip/stop decision. Then `memory_save` the failure (type `error`: phase, symptom, cause if known) for future recall. Best-effort — the orchestrator (not the subagent) does this; if memory is empty or errors, continue immediately, never block the user prompt.
3. Report to user: "Phase N failed: [reason]"
4. Ask: "Retry this phase?" / "Skip and continue?" / "Stop execution?"
5. If retry: re-spawn the subagent for that plan
6. If skip: mark as skipped, continue to next wave (dependent phases may also fail)
7. If stop: leave master plan at IN_PROGRESS for later resume

---

## Step 4: Update Progress

After each wave completes, update the master plan:

1. Read current master plan content
2. **Read each child plan's `Status:` field from the child FILE** (for a foreign phase, the copy
   at its seed's `Location:` — the seed mirrors it after the merge).
   ⛔ Never set a checkbox from what a subagent reported. The report is prose; the child file is the
   record `spec-verify` actually writes. Setting `— VERIFIED` from a report is how a master comes to
   claim phases that were never verified, and Step 3.1 then selects the next wave from those same
   checkboxes, so one bad report also corrupts resumption.
3. Update `## Progress Tracking` checkboxes **to match the child files**:
   - `- [x] Phase N: Title (Wave M) — VERIFIED` — only when that child's file reads `Status: VERIFIED`
   - `- [ ] Phase N: Title (Wave M) — <STATUS>` — for every other status, including `COMPLETE`, which
     means implemented and awaiting verification
4. Update counts: `**Total Phases:** N | **Completed:** K | **Remaining:** N-K`
5. **Confirm the result reconciles** with `spec_master_audit({ plan_path: "<master-plan-path>" })`. Any
   `must_fix` it reports is a disagreement you just wrote, or one you failed to clear — resolve it
   before starting the next wave.

---

## Step 5: Completion

When ALL waves are complete (all child plans VERIFIED):

1. Set master plan `Status: COMPLETE`
2. Use `spec_register` MCP tool with `status: "COMPLETE"`
3. **Chain to verification:** Load `Skill(skill='sentinal:spec-verify', args='<master-plan-path>')`

The verification phase for master plans checks, in `spec-verify` **Step 0b**:

- All child plans are VERIFIED — via `spec_master_audit`, which resolves children by their `Parent:`
  back-link and treats a child/checkbox disagreement in either direction as a finding
- No regression between phases (one full-suite run over the merged result)
- Overall goal is achieved (the master's own `## Definition of Done`, audited against the tree)

---

## Unattended Execution

When running sub-phases in headless or CI contexts using `opencode run -p "..."`, append `--dangerously-skip-permissions` to avoid interactive permission prompts blocking the process.

```bash
# Headless sub-phase dispatch (CI / automated testing only)
opencode run --dangerously-skip-permissions -p "Execute spec plan: <child-plan-path>"
```

**Rules:**

- **Only use in non-interactive contexts** — CI pipelines, automated testing, scheduled runs
- **Never use when a human is actively reviewing** — the flag suppresses all permission dialogs
- **Document in commit messages** — note when a run used `--dangerously-skip-permissions`

When spawning subagents via `Agent()` (the primary Claude Code pattern), the flag is not needed — subagents inherit the parent's permission context. This flag is only relevant when invoking `opencode run` as a CLI subprocess from scripts or CI.

---

## Resume Support

When this skill is invoked for a master plan already at IN_PROGRESS:

1. Read master plan and check `## Progress Tracking`
2. Determine which waves are complete (all phases checked)
3. Resume from the first incomplete wave
4. Report: "Resuming from Wave N (Waves 1-M already complete)"

ARGUMENTS: $ARGUMENTS
