#!/usr/bin/env bash
# compose-smoke.sh — end-to-end check of deploy/compose (Phase 7 / CI).
#
#   [IMAGE=<tag>] [SMOKE_PROJECT=phase7-smoke-x] deploy/scripts/compose-smoke.sh
#
# Brings the stack up under its own project name with random passwords (a temp
# .env, never the user's), then: a token via the `tokens` tool, /readyz through
# Caddy, a write that the embed replica embeds, a search that finds it, both
# api replicas serving, the declarative namespaces (endpoint, hcd), and one
# recall canary run. `docker compose down -v` for that project only runs on
# exit, whatever the outcome. IMAGE reuses a built image; otherwise compose
# builds phase7-sentinal-knowledge:smoke.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
COMPOSE_DIR=$ROOT/deploy/compose
rand() { (LC_ALL=C tr -dc "$1" </dev/urandom | head -c "$2") 2>/dev/null || true; }
PROJECT=${SMOKE_PROJECT:-phase7-smoke-$(rand 'a-z0-9' 8)}
case "$PROJECT" in phase7-*) ;; *) echo "SMOKE_PROJECT must start with phase7-" >&2; exit 2 ;; esac
WORK=$(mktemp -d "${TMPDIR:-/tmp}/phase7-smoke.XXXXXX")
ENV_FILE=$WORK/.env

cat >"$ENV_FILE" <<EOF
KNOWLEDGE_IMAGE=${IMAGE:-phase7-sentinal-knowledge:smoke}
KNOWLEDGE_VERSION=0.0.0-phase7-smoke
KNOWLEDGE_POSTGRES_PASSWORD=$(rand 'A-Za-z0-9' 24)
KNOWLEDGE_OWNER_DB_PASSWORD=$(rand 'A-Za-z0-9' 24)
KNOWLEDGE_APP_DB_PASSWORD=$(rand 'A-Za-z0-9' 24)
KNOWLEDGE_HTTP_BIND=127.0.0.1
KNOWLEDGE_HTTP_PORT=0
KNOWLEDGE_AUTH=tokens
EOF
chmod 600 "$ENV_FILE"

dc() {
  docker compose --project-name "$PROJECT" --project-directory "$COMPOSE_DIR" \
    --env-file "$ENV_FILE" -f "$COMPOSE_DIR/compose.yaml" "$@"
}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "--- logs ($PROJECT) ---" >&2
    dc logs --no-color --tail 40 >&2 2>&1 || true
  fi
  dc --profile canary --profile tools down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

say() { echo "[smoke] $*"; }

if [ -n "${IMAGE:-}" ]; then
  dc up -d --wait --no-build --pull missing
else
  dc up -d --wait --build
fi
say "stack up ($PROJECT)"

LB=$(dc port lb 8080)
BASE=http://$LB
status=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/readyz")
say "readyz via lb: $status"
[ "$status" = 200 ]
status=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/metrics")
[ "$status" = 404 ] || { echo "/metrics reachable through the lb ($status)" >&2; exit 1; }

TOKEN=$(dc run --rm --no-deps tokens create --id smoke --subject smoke \
  --scope knowledge:read --scope knowledge:write --namespace '*' 2>/dev/null)
[ -n "$TOKEN" ] || { echo "no token" >&2; exit 1; }
sleep 2 # the servers reload the tokens file every second
AUTH="authorization: Bearer $TOKEN"

# An origin under the `endpoint` rule (examples/namespaces.txt), so the first
# write is auto-assigned by that rule (D9: the label must hash to the id).
ORIGIN=github.com/endpoint-esports-ltd/phase7-smoke
PID=pid1_$( (printf 'v1\n%s' "$ORIGIN" | sha256sum 2>/dev/null ||
  printf 'v1\n%s' "$ORIGIN" | shasum -a 256) | cut -d' ' -f1)
code=$(curl -s -o "$WORK/write.json" -w '%{http_code}' -X POST \
  "$BASE/v1/projects/$PID/observations" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"uid":"01890000-0000-7000-8000-0000000000bb","sessionId":"smoke","type":"decision","title":"compose smoke decision","content":"the compose stack splits api and embed replicas","filePaths":[],"tags":[],"metadata":{},"timestamp":1766000000000,"visibility":"team","displayName":"'"$ORIGIN"'"}')
say "write: $code"
[ "$code" = 201 ] || { cat "$WORK/write.json" >&2; exit 1; }
assigned=$(dc run --rm --no-deps admin projects list endpoint 2>/dev/null)
case "$assigned" in *"$PID"*) ;; *) echo "not auto-assigned to endpoint: $assigned" >&2; exit 1 ;; esac
say "auto-assigned to endpoint by the origin rule"

lag=0
for _ in $(seq 1 30); do
  lag=$(dc exec -T embed curl -s http://127.0.0.1:7433/metrics |
    awk '/^sentinal_embedding_lag_seconds_count/ {print $2}')
  [ "${lag:-0}" != 0 ] && break
  sleep 1
done
[ "${lag:-0}" != 0 ] || { echo "the embed replica never embedded the write" >&2; exit 1; }
say "embedded by the embed replica"

found=""
for _ in $(seq 1 10); do
  found=$(curl -s -X POST "$BASE/v1/projects/$PID/search" -H "$AUTH" \
    -H 'content-type: application/json' -d '{"query":"split api and embed replicas","limit":5}')
  case "$found" in *'compose smoke decision'*) break ;; esac
  sleep 1
done
case "$found" in *'compose smoke decision'*) ;; *) echo "search: $found" >&2; exit 1 ;; esac
say "search found the write"

# Spread a few more requests, then every api replica must have served some.
for _ in $(seq 1 8); do curl -s -o /dev/null "$BASE/v1/meta" -H "$AUTH"; done
served=0
for i in 1 2; do
  n=$(dc exec -T --index "$i" api curl -s http://127.0.0.1:7433/metrics |
    awk '/^sentinal_http_requests_total/ {s += $2} END {print s + 0}')
  [ "${n%.*}" -gt 0 ] && served=$((served + 1))
done
[ "$served" = 2 ] || { echo "only $served api replica(s) served requests" >&2; exit 1; }
say "both api replicas served requests"

ns=$(dc run --rm --no-deps admin namespaces list 2>/dev/null | awk '{print $1}' | grep -E '^(endpoint|hcd)$' | sort | tr '\n' ' ')
say "namespaces: ${ns% }"
[ "${ns% }" = "endpoint hcd" ]

canary=$(dc --profile canary run --rm --no-deps \
  -e SENTINAL_KNOWLEDGE_SERVER_CANARY_TARGETS="default/$PID" canary 2>&1) || {
  echo "canary failed: $canary" >&2
  exit 1
}
say "canary: $(echo "$canary" | tail -1)"

say "smoke OK"
