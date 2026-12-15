---
name: sentinal-live-smoke
description: |
  End-to-end liveness checks for sentinal's production paths. Use when:
  (1) changing hook behavior (blockExit/deny/hint) — unit tests can pass
  while the live CLI dispatcher path stays old, (2) after deploying the
  OpenCode plugin or restarting a session — the plugin can fail to load
  entirely with no visible symptom, (3) a guard/feature "should" be active
  but isn't blocking/firing, (4) after any sentinal update or install,
  (5) the user asks "is the new version running?", (6) `/health` reports an
  older version than `sentinal --version`.
author: Claude Code
version: 1.2.0
---

# Live-Path Smoke Verification

## When to Use

After changing hooks, the plugin, or upgrading binaries. Unit tests prove
the function works; these checks prove the LIVE path runs that function.
Three real incidents motivated this (one session, all with green suites):
dead `main()` vs live dispatcher (a321bac), plugin load ReferenceError
silently disabling every handler (b644bf2), stale installed binary.

## Solution

### 1. Hooks — the live path is the CLI dispatcher, not main()

Every hook has TWO paths: legacy `main()` in `src/hooks/<name>.ts`
(import.meta.main only — DEAD in production) and the live wrapper in
`src/cli/commands/hook.ts`. Behavior changes MUST land in the dispatcher.
Smoke the real entry exactly as hooks.json invokes it:

```bash
printf '%s' '{"session_id":"s","transcript_path":"/tmp/t","cwd":"'$PWD'","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"Write","tool_input":{"file_path":"<test-file>"}}' \
  | sentinal hook claude file-checker; echo "exit: $?"
# Blocking hooks: expect exit 2 + {"decision":"block",...} on stdout + reason on stderr
```

For permanent coverage, add a subprocess CLI-wiring test (sanctioned for CLI
wiring): see `src/cli/commands/hook.test.ts`.

### 2. OpenCode plugin — verify it LOADED, then that it ACTS

```bash
# Load status (the only place load errors appear):
grep -E "plugins/sentinal.*(loading|failed)" "$(ls -t ~/.local/share/opencode/log/*.log | head -1)"
# Healthy init lines:
grep -E "workspace adaptor registered|Connected to sidecar" ~/.sentinal/plugin.debug.log | tail -2
```

On **OpenCode 2** the plugin is the `plugins/sentinal/` directory, one instance per
location. `GET /api/plugin` on the server lists `{"id":"sentinal", "state":{"status":"active"}}`
once it has loaded (`ctx.plugin.list()` is empty during `setup`); registration
failures are logged as `v2: registering … failed` / `v2 setup failed` in
`~/.sentinal/plugin.debug.log`. See `.sentinal/rules/sentinal-opencode-v2.md`.

Then one behavioral probe: attempt an Edit on a guarded impl file with no
RED state — the TDD guard MUST block it. If the edit goes through, the
plugin is not live (revert the probe edit).

Permanent coverage: `targets/opencode/plugins/sentinal.test.ts` invokes
`SentinalPlugin(mockContext)` and `sentinal-v2.test.ts` runs the V2 `setup` —
both catch any init-time throw.

### 3. Binary / asset staleness

**"Is the new version running?"** — four parts update independently. Run:

```bash
.sentinal/skills/sentinal-live-smoke/scripts/check-versions.sh   # exit 0 = all aligned
```

It compares the binary, the sidecar's `/health`, the version baked into
**both** deployed OpenCode plugin artifacts — `plugins/sentinal.mjs` (OpenCode 1)
and `plugins/sentinal/index.js` (OpenCode 2), under `${XDG_CONFIG_HOME:-~/.config}/opencode/`
— and the installed Claude Code `plugin.json` (tested by
`src/cli/check-versions-script.test.ts`). It prints `opencode --version` and its
major and marks which artifact that major loads: only that one fails the script;
the other (both are always installed) and a missing/unknown OpenCode are
informational.

**User-facing equivalent: `sentinal doctor`** (`src/cli/commands/doctor.ts`) —
same OpenCode/artifact/sidecar report, shipped in the binary, exit 1 when the
artifact the detected major loads is missing or mismatched. Ask users to run it.

Known facts behind the answers:

- **`sentinal update` never restarts the sidecar.** A running sidecar only
  retires itself once no session is active, so during an open session it stays
  on the old version. Fix: `sentinal sidecar restart` — background by default
  since 1.39.0; on ≤1.38.0 add `-d`, or the command blocks and Ctrl+C kills
  the sidecar.
- **The OpenCode plugin baked the PREVIOUS release's version** in every release
  from 2026-03-10 to 1.38.0 (release-build ordering). On those releases a
  "stale" plugin reading is expected, not a failed deploy. Fixed in 1.39.0.
- A running session keeps its already-loaded plugin; start a **new** session.
- `cc plugin.json` carries the release version since the release after
  1.39.2: `release-build.mjs` bakes it (before embed-assets, which embeds it
  verbatim) and `@semantic-release/git` commits it. A mismatch is a real
  failure (`sentinal update --reinstall-plugins`). The **installed** copy only
  carries it once such a release is installed, so `0.1.0` (every earlier
  install) is informational with a `sentinal update` hint, and a missing file
  (OpenCode-only user) reads "not installed".

Manual equivalents:

```bash
sentinal --version                              # matches latest release?
ls -la ~/.sentinal/bin/sentinal                 # build date sane?
sentinal doctor                                 # OpenCode major + both artifacts + sidecar
grep -c "<feature-marker-string>" ~/.config/opencode/plugins/sentinal.mjs          # OpenCode 1
grep -c "<feature-marker-string>" ~/.config/opencode/plugins/sentinal/index.js     # OpenCode 2
ps -p $(cat ~/.sentinal/sidecar.pid) -o command # sidecar runs WHICH binary?
```

The running MCP server / sidecar keeps serving old code after upgrades until
the session/sidecar restarts — disk state ≠ process state.

## Verification

Each probe has a binary outcome (exit code, log line, grep count, blocked
edit). A probe that "looks fine" without one of those is not a probe.

## When NOT to Use

- Pure logic changes with no hook/plugin/binary surface — unit tests suffice.
- Diagnosing CI-only failures → sentinal-ci-only-failures skill.
- Choosing WHERE to implement a feature → sentinal-hook-architecture skill.

## Example

Phase 5 shipped `blockExit` with green tests; the live smoke (650-line file
through `sentinal hook claude file-checker`) returned exit 0 — the change
was in dead `main()`. Fixed in the dispatcher the same hour.

## References

- Memory #123 (dead-path wiring), #126 (plugin load failure), #124 (stale assets),
  #1561/#1676 (sidecar not restarted by update; plugin version bug)
- `scripts/check-versions.sh`
- `src/cli/commands/hook.test.ts`, `targets/opencode/plugins/sentinal.test.ts`
