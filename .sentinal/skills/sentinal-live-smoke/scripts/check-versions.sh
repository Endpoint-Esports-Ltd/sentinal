#!/usr/bin/env bash
# Is the new version actually RUNNING? Compares every independently-updated part.
# Exit 0 only if the binary, the sidecar, the OpenCode plugin artifact the
# installed OpenCode major LOADS, and the Claude Code plugin.json all report the
# binary's version. Informational only: the OpenCode artifact the installed major
# does NOT load, a missing or pre-bake "0.1.0" Claude Code plugin.json, and a
# missing/unknown OpenCode (then both artifacts are informational).
# User-facing equivalent: `sentinal doctor`.
set -uo pipefail
H="${SENTINAL_HOME:-$HOME/.sentinal}"
OCDIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
want=$(sentinal --version 2>/dev/null | head -1)
side=$(curl -s --max-time 5 --unix-socket "$H/sidecar.sock" http://localhost/health 2>/dev/null \
       | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
spid=$(cat "$H/sidecar.pid" 2>/dev/null)
baked() { grep -o 'return "[0-9][0-9.]*";' "$1" 2>/dev/null | head -1 | tr -dc '0-9.'; }
oc1=$(baked "$OCDIR/sentinal.mjs")
oc2=$(baked "$OCDIR/sentinal/index.js")
ocver=$(opencode --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
ocmajor=${ocver%%.*}
case "$ocmajor" in 1|2) ;; *) ocmajor="" ;; esac
ccver=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' \
     "$HOME/.claude/plugins/sentinal-marketplace/plugins/sentinal/.claude-plugin/plugin.json" 2>/dev/null | head -1)
row() { printf '%-22s %-10s %s\n' "$1" "${2:-<none>}" "$3"; }
# mark() runs inside $(...) — a subshell — so it cannot set `bad`; the check
# after each row does.
bad=0; mark() { [ "$1" = "$want" ] && echo ok || echo "$2"; }
redeploy='<- redeploy: sentinal update --reinstall-plugins; then start a NEW session'
row "binary"          "$want" "(reference)"
row "sidecar (pid ${spid:-?})" "$side" "$(mark "$side" '<- restart: sentinal sidecar restart')"; [ "$side" = "$want" ] || bad=1
if [ -n "$ocmajor" ]; then
  row "opencode" "$ocver" "(major $ocmajor)"
else
  row "opencode" "$ocver" "(not installed or unknown major — plugin rows informational)"
fi
# One row per artifact. The one the detected major loads is a real check; the
# other is informational (both are always installed).
oc_row() { # <major> <label> <version>
  if [ "$ocmajor" = "$1" ]; then
    row "$2" "$3" "$(mark "$3" "$redeploy") [loaded by OpenCode $1]"; [ "$3" = "$want" ] || bad=1
  elif [ -z "$3" ]; then
    row "$2" "$3" "(not installed — informational) [OpenCode $1 only]"
  else
    row "$2" "$3" "$(mark "$3" '(differs — informational, not loaded)') [OpenCode $1 only]"
  fi
}
oc_row 1 "opencode plugin v1" "$oc1"
oc_row 2 "opencode plugin v2" "$oc2"
# Releases bake the version into plugin.json since D6 (2026-09-28 plan). A
# missing install (OpenCode-only user) and the pre-bake "0.1.0" are
# informational; any other mismatch is a stale install.
if [ -z "$ccver" ]; then
  row "cc plugin.json" "$ccver" "(not installed)"
elif [ "$ccver" = "0.1.0" ]; then
  row "cc plugin.json" "$ccver" "(pre-bake install, informational — run: sentinal update)"
else
  row "cc plugin.json" "$ccver" "$(mark "$ccver" '<- reinstall: sentinal update --reinstall-plugins')"; [ "$ccver" = "$want" ] || bad=1
fi
[ "$bad" = 0 ] && echo "ALL RUNNING $want" || echo "MISMATCH — processes keep serving old code until restarted"
exit $bad
