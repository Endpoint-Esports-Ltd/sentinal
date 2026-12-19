#!/usr/bin/env bash
# image-offline-check.sh <image> — prove the knowledge-server image needs no
# network at runtime (Phase 7 / CI).
#
# Starts pgvector and the image on a Docker `--internal` network (no egress:
# nothing can be downloaded), creates the owner/app roles, runs `migrate`,
# creates a token with `tokens create` into a fresh named volume (checks the
# image's 10001-owned secrets dir), starts `serve` with a read-only root
# filesystem, a tmpfs /tmp and uid 10001, and waits for /readyz = 200 with the
# model loaded. Then one write must be embedded and found by search.
#
# Everything it creates is named phase7-offline-<id> and removed on exit,
# whatever the outcome. Nothing else is touched.
set -euo pipefail

IMAGE=${1:?usage: image-offline-check.sh <image>}
PG_IMAGE=${PG_IMAGE:-pgvector/pgvector:pg17}
# rand <charset> <n>: `head` closing the pipe SIGPIPEs `tr`; ignore that.
rand() { (LC_ALL=C tr -dc "$1" </dev/urandom | head -c "$2") 2>/dev/null || true; }
ID=phase7-offline-$(rand 'a-z0-9' 8)
NET=$ID-net
PG=$ID-pg
SRV=$ID-srv
VOL=$ID-secrets
OWNER_PW=$(rand 'A-Za-z0-9' 24)
APP_PW=$(rand 'A-Za-z0-9' 24)
READY_TIMEOUT=${READY_TIMEOUT:-90}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "--- server log ($SRV) ---" >&2
    docker logs "$SRV" 2>&1 | tail -40 >&2 || true
  fi
  docker rm -f "$SRV" "$PG" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  exit "$rc"
}
trap cleanup EXIT

say() { echo "[offline-check] $*"; }

docker network create --internal "$NET" >/dev/null
docker volume create "$VOL" >/dev/null
say "network $NET is internal (no egress)"

docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_PASSWORD="$OWNER_PW" "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done
sleep 2
docker exec "$PG" psql -q -v ON_ERROR_STOP=1 -U postgres \
  -c "CREATE ROLE sentinal_owner LOGIN PASSWORD '$OWNER_PW'" \
  -c "CREATE ROLE sentinal_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '$APP_PW'" \
  -c "CREATE DATABASE sentinal OWNER sentinal_owner"
docker exec "$PG" psql -q -v ON_ERROR_STOP=1 -U postgres -d sentinal \
  -c "CREATE EXTENSION IF NOT EXISTS vector"

OWNER_URL="postgres://sentinal_owner:$OWNER_PW@$PG:5432/sentinal"
APP_URL="postgres://sentinal_app:$APP_PW@$PG:5432/sentinal"
SECRETS=/var/lib/sentinal/secrets

docker run --rm --network "$NET" --read-only --tmpfs /tmp \
  -e SENTINAL_KNOWLEDGE_SERVER_MIGRATE_DATABASE_URL="$OWNER_URL" \
  "$IMAGE" migrate

TOKEN=$(docker run --rm --network none --read-only --tmpfs /tmp \
  -v "$VOL:$SECRETS" "$IMAGE" \
  tokens create --file "$SECRETS/tokens.json" --id offline-check \
  --subject offline-check --scope knowledge:write --namespace '*' 2>/dev/null)
[ -n "$TOKEN" ] || { echo "tokens create printed no token" >&2; exit 1; }

docker run -d --name "$SRV" --network "$NET" \
  --read-only --tmpfs /tmp --user 10001:10001 \
  -v "$VOL:$SECRETS:ro" \
  -e SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL="$APP_URL" \
  -e SENTINAL_KNOWLEDGE_SERVER_AUTH=tokens \
  -e SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE="$SECRETS/tokens.json" \
  "$IMAGE" serve >/dev/null

in_srv() { docker exec "$SRV" "$@"; }
status=000
for i in $(seq 1 "$READY_TIMEOUT"); do
  status=$(in_srv curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:7433/readyz 2>/dev/null || true)
  [ "$status" = 200 ] && break
  sleep 1
done
[ "$status" = 200 ] || { echo "/readyz never returned 200 (last: $status)" >&2; exit 1; }
READY=$(in_srv curl -s http://127.0.0.1:7433/readyz)
say "/readyz 200 after ${i}s: $READY"
case "$READY" in *'"model":true'*) ;; *) echo "model not loaded" >&2; exit 1 ;; esac

health=$(docker inspect -f '{{.Config.User}}' "$SRV")
say "running as user $health, read-only rootfs"

PID=pid1_$(printf 'v1\ngithub.com/example/offline-check' | sha256sum 2>/dev/null | cut -d' ' -f1 \
  || printf 'v1\ngithub.com/example/offline-check' | shasum -a 256 | cut -d' ' -f1)
AUTH="authorization: Bearer $TOKEN"
code=$(in_srv curl -s -o /dev/null -w '%{http_code}' -X POST \
  "http://127.0.0.1:7433/v1/projects/$PID/observations" -H "$AUTH" \
  -H 'content-type: application/json' \
  -d '{"uid":"01890000-0000-7000-8000-0000000000aa","sessionId":"offline","type":"discovery","title":"offline image check","content":"the image embeds with no network","filePaths":[],"tags":[],"metadata":{},"timestamp":1766000000000,"visibility":"team"}')
[ "$code" = 201 ] || { echo "write returned $code" >&2; exit 1; }

for _ in $(seq 1 30); do
  lag=$(in_srv curl -s http://127.0.0.1:7433/metrics | awk '/^sentinal_embedding_lag_seconds_count/ {print $2}')
  [ "${lag:-0}" != 0 ] && break
  sleep 1
done
[ "${lag:-0}" != 0 ] || { echo "the write was never embedded" >&2; exit 1; }

found=$(in_srv curl -s -X POST "http://127.0.0.1:7433/v1/projects/$PID/search" -H "$AUTH" \
  -H 'content-type: application/json' -d '{"query":"embeds with no network","limit":5}')
case "$found" in *'offline image check'*) ;; *) echo "search did not find the write: $found" >&2; exit 1 ;; esac
say "write embedded offline and found by search"
say "OK"
