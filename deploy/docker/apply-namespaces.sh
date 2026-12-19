#!/bin/sh
# sentinal-apply-namespaces <file> — declarative namespaces for the knowledge
# server (installed in the image as /usr/local/bin/sentinal-apply-namespaces;
# used by the compose `namespaces` service and the Helm post-install Job).
#
# One namespace per line:
#
#   <tenant> <namespace> [--project <projectId>]... [--origin <glob>]...
#
# Blank lines and lines starting with # are ignored. Each line runs
# `knowledge-server namespaces create` (idempotent) and, when rules are
# given, `namespaces set-rules` (replaces that namespace's rules). Rules only
# ever apply to UNASSIGNED projects (master plan D9). Connects with
# SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL as the app role: no admin token.
# Stops at the first failure.
set -eu
# Origin rules are globs (github.com/org/*): never expand them as paths.
set -f

file=${1:?usage: sentinal-apply-namespaces <file>}
bin=${SENTINAL_BIN:-sentinal}

# Read from fd 3 so the commands below cannot consume the file.
while IFS= read -r line <&3 || [ -n "$line" ]; do
  case "$line" in '' | \#*) continue ;; esac
  # shellcheck disable=SC2086 # word splitting is the line format
  set -- $line
  [ "$#" -ge 2 ] || { echo "apply-namespaces: bad line: $line" >&2; exit 2; }
  tenant=$1
  ns=$2
  shift 2
  "$bin" knowledge-server namespaces create "$ns" --tenant "$tenant"
  if [ "$#" -gt 0 ]; then
    "$bin" knowledge-server namespaces set-rules "$ns" --tenant "$tenant" "$@"
  fi
done 3<"$file"
