#!/usr/bin/env bash
# Phase 4 Task 15: k6 load suite + SLO gate (see README.md).
#
#   ADMIN_URL=postgres://postgres:pw@127.0.0.1:5432/postgres tests/load/run.sh
#
# 1. Seeds `sentinal_load` (1k/10k/100k-row projects; skip with SKIP_SEED=1).
# 2. Split topology: `--role api` (:7531) + `--role embed` (:7532) →
#    search.js, session-start.js, mixed.js (the gate: search during an
#    embed backlog).
# 3. Combined: `--role all` (:7533) → mixed.js again.
# 4. Prints the report (bun tests/load/report.ts) to stdout and
#    $OUT/report.md.
# Servers are started here and stopped by PID; k6 runs in grafana/k6
# (container name sentinal-load-k6). Everything is written under $OUT.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${OUT:-${TMPDIR:-/tmp}/sentinal-load}
ADMIN_URL=${ADMIN_URL:?set ADMIN_URL to a superuser Postgres URL}
K6_IMAGE=${K6_IMAGE:-grafana/k6:latest}
DURATION=${DURATION:-30s}
MIXED_DURATION=${MIXED_DURATION:-60s}
RATE=${RATE:-20}
WRITE_RATE=${WRITE_RATE:-20}
PIDS=()

cleanup() {
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  docker rm -f sentinal-load-k6 >/dev/null 2>&1 || true
}
trap cleanup EXIT

mkdir -p "$OUT/out"
if [ "${SKIP_SEED:-0}" != 1 ]; then
  bun "$ROOT/tests/load/seed.ts" --admin-url "$ADMIN_URL" --out "$OUT" \
    --sizes "${SIZES:-1000,10000,100000}"
fi
seed() { bun -e "console.log(require('$OUT/seed.json').$1)"; }
APP_URL=$(seed appUrl)
TOKEN=$(seed token)

OWNER_URL=$(seed ownerUrl)
MIXED_PID=$(bun -e "console.log(require('$OUT/seed.json').projects['10000'])")
# reset_mixed: delete what mixed.js wrote to the 10k project (vectors,
# entities and embed jobs cascade), so every scenario and every later run
# starts from the seeded rows with no embed backlog. Without it the "10k"
# project grew to 27k rows over repeated runs and the embed replica spent the
# next run catching up (Task 15: every row 3-20x slower).
reset_mixed() {
  bun -e "
    const { SQL } = require('bun');
    const sql = new SQL({ url: '$OWNER_URL', max: 1 });
    const r = await sql\`DELETE FROM observations WHERE project_id = \${'$MIXED_PID'}
      AND id > \${Number('$1')} RETURNING 1\`;
    console.log('reset_mixed: removed', r.length, 'rows');
    await sql.close();
  "
}
MIXED_MAX=$(bun -e "
  const { SQL } = require('bun');
  const sql = new SQL({ url: '$OWNER_URL', max: 1 });
  const [r] = await sql\`SELECT coalesce(max(id), 0)::text AS m FROM observations WHERE project_id = \${'$MIXED_PID'}\`;
  console.log(r.m);
  await sql.close();
")

# start <role> <port>: background server, PID recorded, waits for /readyz.
start() {
  local role=$1 port=$2 threads=${EMBED_THREADS:-1} poll=${EMBED_POLL_MS:-500}
  # A dedicated embed replica gets every core and polls faster: Bun.SQL has
  # no LISTEN, so it learns of another replica's writes only by polling.
  if [ "$role" = embed ]; then
    threads=${EMBED_ROLE_THREADS:-0}
    poll=${EMBED_ROLE_POLL_MS:-100}
  fi
  SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL="$APP_URL" \
    SENTINAL_KNOWLEDGE_SERVER_APP_ROLE=sentinal_load_app \
    SENTINAL_KNOWLEDGE_SERVER_AUTH=tokens \
    SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE="$OUT/tokens.json" \
    SENTINAL_KNOWLEDGE_SERVER_RATE_PER_MIN=0 \
    SENTINAL_KNOWLEDGE_SERVER_EMBED_THREADS="$threads" \
    SENTINAL_KNOWLEDGE_SERVER_EMBED_POLL_MS="$poll" \
    bun "$ROOT/src/cli/index.ts" knowledge-server serve --role "$role" --port "$port" \
    >"$OUT/out/server-$role-$port.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 180); do
    curl -fsS "http://127.0.0.1:$port/readyz" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "server $role on :$port never became ready (see $OUT/out/server-$role-$port.log)" >&2
  exit 1
}

stop_all() {
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && wait "$pid" 2>/dev/null || true; done
  PIDS=()
}

# scrape <label> <phase> <role:port>...
scrape() {
  local label=$1 phase=$2
  shift 2
  for rp in "$@"; do
    curl -fsS "http://127.0.0.1:${rp#*:}/metrics" >"$OUT/out/$label.${rp%%:*}.$phase.metrics"
  done
}

# k6run <label> <script> <port> [ENV=value...]
k6run() {
  local label=$1 script=$2 port=$3
  shift 3
  local envs=()
  for kv in "$@"; do envs+=(-e "$kv"); done
  docker run --rm --name sentinal-load-k6 \
    -v "$OUT:/load" -v "$ROOT/tests/load:/scripts:ro" \
    -e BASE_URL="http://host.docker.internal:$port" -e TOKEN="$TOKEN" \
    -e SEED=/load/seed.json -e SUMMARY="/load/out/$label.json" \
    -e DURATION="$DURATION" -e RATE="$RATE" ${envs[@]+"${envs[@]}"} \
    "$K6_IMAGE" run --quiet "/scripts/$script" >"$OUT/out/$label.k6.log" 2>&1 || true
}

rm -f "$OUT"/out/*.json "$OUT"/out/*.metrics

# --- split: api + embed -------------------------------------------------
start api 7531
start embed 7532
scrape search before api:7531
k6run search search.js 7531 SIZES="${SIZES:-1000,10000,100000}"
scrape search after api:7531
scrape session before api:7531
k6run session session-start.js 7531 SIZE=10000
scrape session after api:7531
scrape mixed-split before api:7531 embed:7532
k6run mixed-split mixed.js 7531 SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10 # let the embed backlog drain into the lag histogram
scrape mixed-split after api:7531 embed:7532
stop_all

# --- combined: --role all -----------------------------------------------
reset_mixed "$MIXED_MAX"
start all 7533
scrape mixed-all before all:7533
k6run mixed-all mixed.js 7533 SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10
scrape mixed-all after all:7533
stop_all
reset_mixed "$MIXED_MAX"

bun "$ROOT/tests/load/report.ts" "$OUT" | tee "$OUT/report.md"
