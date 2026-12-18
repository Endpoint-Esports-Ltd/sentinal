# Orca tools act as the wrong coordinator on OpenCode 2 (issue #20) Fix Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Bugfix

## Summary

**Symptom:** On OpenCode 2, `orca_status` reports another Orca terminal's handle. Runs that `orca_dispatch` or `orca_rebind` create or bind are bound to that terminal. Workers' `ask` and `worker_done` go to that terminal's mailbox, where another session can consume or answer them. The real coordinator's `orca_wait` times out empty.

**Trigger:** OpenCode 2 runs one shared `opencode serve --service` per machine, and it spawns every `sentinal mcp-server`. The MCP servers therefore inherit the environment of whichever Orca terminal started the service, not the environment of the terminal the coordinating agent runs in. Claude Code and OpenCode 1 are unaffected because there the MCP server is a child of the agent.

**Root Cause:** The tools never pass the coordinator's identity to Orca. `src/orca/cli.ts:206` spawns `orca` with `{...process.env, ...opts.env}`, and no `orca_*` call site passes `opts.env`. Every `orca orchestration …` therefore resolves its caller from the MCP process's inherited `ORCA_TERMINAL_HANDLE`. The same stale value is read explicitly in:

- `src/orca/detect.ts:45`, for `orca_status`.
- `src/orca/dispatch.ts:76-77`, for `ensureRun`. Only `orca_dispatch` has a `coordinator_handle` override, and it is used only for `--from` on `run-current`, `run-use` and `run-create`.
- `src/orca/mcp-tools-coord.ts:125-126`, for `orca_rebind`. It reads `mine` from the environment, so a rebind binds to the stale handle again.

## Investigation

- **Reproduced live in this session.** All five `sentinal mcp-server` processes have the same parent, pid 14407, the shared service. They carry `ORCA_TERMINAL_HANDLE=term_d9c4…`. This session's shell has `term_1da4…`.
- **Orca's caller resolution** (Orca 1.4.313, probed with read-only commands):
  - The default caller comes from the environment. `ORCA_TERMINAL_HANDLE=<other live handle> orca orchestration run-current` answered as that terminal and returned its bound run.
  - `--from <other live handle>` on `run-current` was also accepted.
  - `check --terminal <other handle>` was refused: `consumer_fenced: This terminal is attested as <own> and cannot act as <other>`. The attestation comes from `ORCA_AGENT_LAUNCH_TOKEN`: without it Orca answers `stable_pane_required`.
  - A clean environment with only `PATH`, `HOME`, `ORCA_TERMINAL_HANDLE` and `ORCA_AGENT_LAUNCH_TOKEN` is enough for `check --peek` to succeed.
  - Conclusion: an explicit `--terminal`/`--from` flag can be fenced. Overriding the spawned process's environment is the mechanism Orca accepts.
- **Handle-sensitive commands**, from `--help`:
  - `run-current`, `run-use`, `run-create`, `task-create`, `worker-start` and `reply` take `--from` and default to the environment.
  - `check` takes `--terminal` and defaults to the environment.
  - `worker-stop`, `worker-release`, `worker-abandon`, `worker-show`, `worker-read`, `worker-list --run` and `request-show` have no caller flag, so only the environment can identify the caller for them.
- **Pattern to follow:** `cli.ts` already supports a per-call `env` that is merged over `process.env` (`OrcaRunnerOptions.env`, `:29-30`). Every tool reaches the CLI through the injected `deps.runner` (`OrcaToolsDeps`, `mcp-tools-shared.ts:22`). Wrapping that runner once per tool call therefore covers every nested call (dispatch, stall collection, prewarm, attempts) without touching each `runOrca` site.
- **Memory:** observation #2784 records the same diagnosis from the 2026-12-18 incident (run `run_fb1ac3664f14`) and the two workarounds: restart the service from the coordinator's tab, or drive the CLI from the shell.

## Behavior Contract

### Fix Property (C => P)

**When condition C holds:** an `orca_*` tool is called with `coordinator_handle` = H. H is the caller's `$ORCA_TERMINAL_HANDLE`, read from the agent's own shell.
**Property P must hold:**

- Every `orca` process spawned for that call runs with `ORCA_TERMINAL_HANDLE=H`. The value comes from the caller, never from the MCP server's environment.
- `ensureRun` expects H.
- `orca_rebind` binds the run to H.
- `orca_status` reports H. When H differs from the server's environment handle, it also reports `handle_mismatch: true` with a loud warning: the server's handle is stale (OpenCode 2 shared service), and the caller's handle will be used.

### Preservation Property (!C => unchanged)

**When condition C does NOT hold** (no `coordinator_handle`, which is the Claude Code and OpenCode 1 case): every tool behaves as today, using the MCP environment's handle. The argv for every existing call is unchanged; no new flags are added.

## Fix Approach

**Files:**

- `src/orca/mcp-tools-shared.ts`
  - `callerHandle(args)`: trimmed, or undefined.
  - `coordinatorDeps(deps, handle)`: returns deps whose `runner` merges `{ORCA_TERMINAL_HANDLE: handle}` into each call's `env`, and whose `env` reports that handle.
  - A shared zod field, `coordinatorHandleField`, described as: "Your own $ORCA_TERMINAL_HANDLE, read from your shell. Required on OpenCode 2, whose shared service gives this server another terminal's handle."
- `src/orca/mcp-tools.ts` (`orca_status`, `orca_dispatch`), `mcp-tools-start.ts`, `mcp-tools-wait.ts`, `mcp-tools-settle.ts` (`ack`, `stop`, `release`, `remove_worktree`), `mcp-tools-coord.ts` (`reply`, `rebind`) and `mcp-tools-abandon.ts`: each accepts `coordinator_handle` and runs its body with `coordinatorDeps`. `orca_dispatch` keeps its existing parameter but now also gets the env override.
- `src/orca/detect.ts`: `detectOrca` takes an optional caller handle and returns `serverHandle`, `callerHandle` and `handleMismatch`. `handle` becomes the caller's handle when one is given.
- `src/orca/mcp-tools-coord.ts`: `orca_rebind` uses the caller's handle for `mine` and for the env override. Its "previous holder is live" refusal is unchanged.
- Skills and commands:
  - `targets/claude-code/commands/spec-master-execute.md` and `spec-implement.md`.
  - `targets/opencode/skills/spec-master-execute/SKILL.md` and `spec-implement/SKILL.md`.
  - Change: run `echo $ORCA_TERMINAL_HANDLE` once in the shell, then pass `coordinator_handle` to every `orca_*` call. If `orca_status` reports a mismatch, say so to the user.
  - Regenerate the parity baselines (`src/cli/target-parity.test.ts`, see the `sentinal-parity-baselines` skill).
- Docs:
  - `.sentinal/rules/sentinal-mcp-servers.md`: the Orca section and the caller-identity rule.
  - `README.md`: the Orca tools table, if it lists parameters.
  - `.sentinal/skills/sentinal-orca-cli/SKILL.md`: the caller-resolution facts above.
  - Any prose that suggests raw CLI use must say to parse the LAST JSON document.

**Strategy:** Fix at the source, the identity handed to the spawned CLI.

- Use an environment override rather than an explicit `--terminal`/`--from` flag, because Orca fences explicit flags against the attested terminal. The existing `--from` in `ensureRun` stays. Task 1 checks live that it is accepted for the caller's own handle.
- Never forward `ORCA_AGENT_LAUNCH_TOKEN` through tool arguments; it is a credential. If the live check in Task 1 shows that mutations from the service process are fenced without the caller's token, stop. Then switch the plan to fail-closed: tools refuse with `coordinator_mismatch` and give the documented recovery. Ask the user before changing approach.

**Tests:** extend `src/orca/mcp-tools.test.ts`, `mcp-tools-start.test.ts`, `mcp-tools-settle.test.ts`, `mcp-tools-coord.test.ts`, `mcp-tools-abandon.test.ts` and `detect.test.ts`, plus a new `src/orca/mcp-tools-handle.test.ts`. The fake runner records the `env` of every call. The server's environment holds a stale handle S, and the caller passes H. Every spawned call must carry `ORCA_TERMINAL_HANDLE=H`. `orca_status` reports the mismatch, and `orca_rebind` runs `run-use` as H. Preservation: without `coordinator_handle`, the recorded calls equal today's (no env override).

**Defense-in-depth:**

- `orca_status` is the entry check: it warns on a mismatch.
- `ensureRun` keeps refusing a run bound to a handle other than the expected one, which is now the caller's.
- `orca_rebind` keeps its live-holder refusal.

## Progress

- [x] Task 1: Live check of the Orca caller-identity mechanism
- [x] Task 2: Regression tests
- [x] Task 3: Implement
- [x] Task 4: Prose, parity, docs
- [x] Task 5: Verify
      **Tasks:** 5 | **Done:** 5 | **Left:** 0

## Implementation Notes

- **Task 1 (live, Orca 1.4.313):** from this terminal, `ORCA_TERMINAL_HANDLE=<B>` against a throwaway
  terminal B created a Run bound to B (`run-create`) and ran `check --run <it> --wait` as B. An
  explicit `--from B` was fenced (`consumer_fenced`) for `run-current` and `run-use`. Result:
  environment override everywhere; `ensureRun`'s old `--from` is removed, because it would have been
  fenced on OpenCode 2. Probe Run `run_3b3dc9599079` remains (Orca cannot delete Runs); the probe
  terminal is closed.
- **Deviation:** `dispatch.test.ts`'s `--from` test now asserts the environment override, and
  there is a new preservation test (no handle → no override).

## Tasks

### Task 1: Live check of the Orca caller-identity mechanism

**Objective:** Confirm that an environment override of `ORCA_TERMINAL_HANDLE` lets a process attested as terminal A act as live terminal B. Check this for one mutation and one consuming check, using a throwaway Run: `run-create`, then `check --wait --timeout-ms 1000`, then clean up. Record the results in the `sentinal-orca-cli` skill.
**Gate:** If Orca fences it, stop and ask the user (fail-closed alternative, see Strategy).

### Task 2: Regression tests

**Files:** the `src/orca/*.test.ts` files listed above.
**TDD:** Write the tests and confirm they FAIL before any implementation.

### Task 3: Implement

**Files:** `src/orca/mcp-tools-shared.ts`, `detect.ts`, `mcp-tools*.ts`.
**Verify:** `bun test src/orca/`

### Task 4: Prose, parity, docs

**Files:** the targets' skills and commands, the parity fixtures, `.sentinal/rules/sentinal-mcp-servers.md`, `README.md`, and `.sentinal/skills/sentinal-orca-cli/SKILL.md`.
**Verify:** `bun test src/cli/target-parity.test.ts src/cli/target-assets.test.ts`

### Task 5: Verify

**Objective:** Full suite plus quality checks.
**Verify:** `bun test && bun run typecheck && bun run typecheck:plugin && bun run lint && bun run format:check`

## Verification

- Regression: `bun test src/orca/mcp-tools-handle.test.ts` covers the Fix Property (12 tests: every
  tool runs as the caller; `orca_status` mismatch; `orca_rebind`) and the Preservation Property (no
  handle → no env override, no flags). `dispatch.test.ts` and `cli.test.ts` have unit tests for the
  same.
- Full suite: 5080 pass, 0 fail.
- `bun run typecheck`, `typecheck:plugin`, `lint` and `format:check` are clean.
- Parity: the baselines were regenerated; only hunk offsets moved.
- Not covered: an end-to-end run with two real OpenCode 2 terminals. The mechanism was verified live
  against the Orca CLI (Task 1).
