#!/usr/bin/env bash
# Phase 7 Task 6: tests/load (unchanged) against the compose stack, with
# Postgres, the api replicas, the embed replica, Caddy and k6 on disjoint
# CPUs (compose.load.yaml). Mirrors tests/load/run.sh's phases and file names:
#
#   [IMAGE=<tag>] [OUT=<dir>] deploy/compose/load/run.sh
#
# 1. Starts Postgres (project phase7-load, random passwords), seeds
#    `sentinal_load` from the host (tests/load/seed.ts; SIZES, SKIP_SEED=1).
# 2. Split: 2 x `--role api` behind Caddy + 1 x `--role embed`
#    → search, session, mixed-split (k6 → Caddy).
# 3. Combined: lb/api/embed stopped, `--role all` alone on their CPUs
#    → mixed-all (k6 → the server directly, as in Phase 4).
# 4. bun tests/load/report.ts $OUT → $OUT/report.md.
# /metrics stays on loopback: scrapes run inside each container (both api
# replicas' scrapes are concatenated; the report sums their buckets).
# `docker compose down -v` for phase7-load runs on exit, whatever happens.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
COMPOSE_DIR=$ROOT/deploy/compose
OUT=${OUT:-${TMPDIR:-/tmp}/phase7-load}
DURATION=${DURATION:-30s}
MIXED_DURATION=${MIXED_DURATION:-60s}
RATE=${RATE:-20}
WRITE_RATE=${WRITE_RATE:-20}
SIZES=${SIZES:-1000,10000,100000}
PG_PORT=${LOAD_PG_PORT:-55432}
rand() { (LC_ALL=C tr -dc "$1" </dev/urandom | head -c "$2") 2>/dev/null || true; }

# --- CPU budget: fail fast rather than oversubscribe silently -------------
max_cpu() {
  local max=0 set part n
  for set in "$@"; do
    for part in ${set//,/ }; do
      n=${part##*-}
      [ "$n" -gt "$max" ] && max=$n
    done
  done
  echo "$max"
}
NEED=$(($(max_cpu "${LOAD_CPUS_POSTGRES:-0-2}" "${LOAD_CPUS_API:-3-4}" \
  "${LOAD_CPUS_EMBED:-5-6}" "${LOAD_CPUS_LB:-7}" "${LOAD_CPUS_K6:-8-9}" \
  "${LOAD_CPUS_ALL:-3-6}") + 1))
HAVE=$(docker info --format '{{.NCPU}}')
if [ "$HAVE" -lt "$NEED" ]; then
  echo "Docker has $HAVE CPUs; the cpusets need $NEED (set LOAD_CPUS_* to fit)" >&2
  exit 2
fi

mkdir -p "$OUT/out"
# k6 (uid 12345) writes its summaries here; the directory is outside the repo.
chmod 0777 "$OUT/out"
ENV_FILE=$(mktemp "${TMPDIR:-/tmp}/phase7-load-env.XXXXXX")
PG_PASSWORD=$(rand 'A-Za-z0-9' 24)
cat >"$ENV_FILE" <<EOF
KNOWLEDGE_IMAGE=${IMAGE:-phase7-sentinal-knowledge:load}
KNOWLEDGE_VERSION=0.0.0-phase7-load
KNOWLEDGE_POSTGRES_PASSWORD=$PG_PASSWORD
KNOWLEDGE_OWNER_DB_PASSWORD=$(rand 'A-Za-z0-9' 24)
KNOWLEDGE_APP_DB_PASSWORD=$(rand 'A-Za-z0-9' 24)
KNOWLEDGE_HTTP_BIND=127.0.0.1
KNOWLEDGE_HTTP_PORT=0
KNOWLEDGE_AUTH=tokens
EOF
chmod 600 "$ENV_FILE"
export LOAD_OUT=$OUT LOAD_PG_PORT=$PG_PORT LOAD_APP_DB_URL=pending

dc() {
  docker compose -p phase7-load --project-directory "$COMPOSE_DIR" \
    --env-file "$ENV_FILE" -f "$COMPOSE_DIR/compose.yaml" \
    -f "$COMPOSE_DIR/load/compose.load.yaml" "$@"
}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then dc --profile all logs --no-color --tail 40 >&2 2>&1 || true; fi
  dc --profile all --profile k6 down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$ENV_FILE"
  exit "$rc"
}
trap cleanup EXIT

say() { echo "[load] $*"; }
BUILD=(--build)
[ -n "${IMAGE:-}" ] && BUILD=(--no-build)

# --- 1. Postgres + seed ------------------------------------------------------
dc up -d --wait "${BUILD[@]}" postgres
say "postgres up on 127.0.0.1:$PG_PORT"
if [ "${SKIP_SEED:-0}" != 1 ]; then
  bun "$ROOT/tests/load/seed.ts" \
    --admin-url "postgres://postgres:$PG_PASSWORD@127.0.0.1:$PG_PORT/postgres" \
    --out "$OUT" --sizes "$SIZES"
fi
seed() { bun -e "console.log(require('$OUT/seed.json').$1)"; }
TOKEN=$(seed token)
OWNER_URL=$(seed ownerUrl)
# The servers reach Postgres by service name, not the host's published port.
LOAD_APP_DB_URL=$(bun -e "
  const u = new URL(require('$OUT/seed.json').appUrl);
  u.hostname = 'postgres'; u.port = '5432';
  console.log(u.toString());")
export LOAD_APP_DB_URL
# seed.ts writes tokens.json 0600 for the host user; the servers (uid 10001)
# need to read it. It holds sha256 hashes only.
cp "$OUT/tokens.json" "$OUT/server-tokens.json"
chmod 0644 "$OUT/server-tokens.json"

MIXED_PID=$(bun -e "console.log(require('$OUT/seed.json').projects['10000'])")
sql() {
  bun -e "
    const { SQL } = require('bun');
    const sql = new SQL({ url: process.env.OWNER_URL, max: 1 });
    $1
    await sql.close();" 2>&1
}
MIXED_MAX=$(OWNER_URL=$OWNER_URL sql "
  const [r] = await sql\`SELECT coalesce(max(id), 0)::text AS m FROM observations
    WHERE project_id = \${'$MIXED_PID'}\`;
  console.log(r.m);")
# As tests/load/run.sh: drop what mixed.js wrote, so each phase starts from
# the seeded rows with no embed backlog.
reset_mixed() {
  OWNER_URL=$OWNER_URL sql "
    const r = await sql\`DELETE FROM observations WHERE project_id = \${'$MIXED_PID'}
      AND id > \${Number('$MIXED_MAX')} RETURNING 1\`;
    console.log('reset_mixed: removed', r.length, 'rows');"
}

# scrape <label> <phase> <service>... — /metrics from inside each container.
scrape() {
  local label=$1 phase=$2 svc n i file
  shift 2
  for svc in "$@"; do
    file="$OUT/out/$label.$svc.$phase.metrics"
    : >"$file"
    n=$(dc ps -q "$svc" | wc -l | tr -d ' ')
    for i in $(seq 1 "$n"); do
      dc exec -T --index "$i" "$svc" curl -fsS http://127.0.0.1:7433/metrics >>"$file"
    done
  done
}

# k6run <label> <script> <base-url> [ENV=value...]
k6run() {
  local label=$1 script=$2 base=$3 kv
  shift 3
  local envs=()
  for kv in "$@"; do envs+=(-e "$kv"); done
  dc --profile k6 run --rm --no-deps \
    -e BASE_URL="$base" -e TOKEN="$TOKEN" -e SEED=/load/seed.json \
    -e SUMMARY="/load/out/$label.json" -e DURATION="$DURATION" -e RATE="$RATE" \
    ${envs[@]+"${envs[@]}"} k6 run --quiet "/scripts/$script" \
    >"$OUT/out/$label.k6.log" 2>&1 || true
  say "$label done"
}

rm -f "$OUT"/out/*.json "$OUT"/out/*.metrics
reset_mixed

# --- 2. split: 2 x api behind Caddy + embed ----------------------------------
dc up -d --wait "${BUILD[@]}" api embed lb
say "split stack up"
LB=http://lb:8080
scrape search before api
k6run search search.js "$LB" SIZES="$SIZES"
scrape search after api
scrape session before api
k6run session session-start.js "$LB" SIZE=10000
scrape session after api
scrape mixed-split before api embed
k6run mixed-split mixed.js "$LB" SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10 # let the embed backlog drain into the lag histogram
scrape mixed-split after api embed
dc stop lb api embed

# --- 3. combined: --role all, alone on the api + embed CPUs ------------------
reset_mixed
dc --profile all up -d --wait --no-build all
say "combined server up"
scrape mixed-all before all
k6run mixed-all mixed.js http://all:7433 SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10
scrape mixed-all after all
dc --profile all stop all
reset_mixed

# --- 4. report ---------------------------------------------------------------
{
  echo "Topology: compose stack, isolated cpusets on one host (Docker VM with $HAVE vCPUs),"
  echo "not dedicated hardware. postgres=${LOAD_CPUS_POSTGRES:-0-2} api(x2)=${LOAD_CPUS_API:-3-4}"
  echo "embed=${LOAD_CPUS_EMBED:-5-6} lb=${LOAD_CPUS_LB:-7} k6=${LOAD_CPUS_K6:-8-9} all=${LOAD_CPUS_ALL:-3-6}"
  echo
  bun "$ROOT/tests/load/report.ts" "$OUT"
} | tee "$OUT/report.md"
