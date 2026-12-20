#!/usr/bin/env bash
# run.sh's suite (tests/load, unchanged) with each tier on its OWN MACHINE:
# the same phases, file names and report, but plain `docker run` over SSH
# instead of one compose project, so traffic crosses a real network.
#
#   LOAD_SSH_PG=<ssh dest> LOAD_ADDR_PG=<its LAN address> \
#   LOAD_SSH_API=<ssh dest> LOAD_ADDR_API=<its LAN address> \
#   LOAD_SSH_EMBED=<ssh dest> LOAD_SSH_K6=<ssh dest> \
#   [OUT=<dir>] deploy/compose/load/run-multihost.sh
#
# Roles: PG = Postgres (+ the seeder, the image build); API = 2 x `--role api`
# behind Caddy, later `--role all` alone; EMBED = `--role embed`; K6 = k6.
# Hosts may repeat (e.g. K6 on the PG host with LOAD_CPUS_K6 / LOAD_CPUS_PG
# keeping them on disjoint cores). The image is built on the PG host from
# `git archive ${LOAD_REF:-HEAD}` and copied to the others with docker
# save | load through this machine. Everything is named mhload-*; the hosts'
# own containers are never touched. On exit, whatever happens: every
# mhload-* container (with its volumes), the mhload network, the remote work
# dir, and each image this run pulled or built (images that were already
# present stay). Docker's build cache on the PG host is left alone.
#
# LOAD_DOCKER (default "sudo docker"), LOAD_SUDO (default "sudo", for removing
# files written by container users), LOAD_EMBED_THREADS (the embed node's
# ONNX threads; default 0 = every core, it owns its machine),
# LOAD_EMBED_THREADS_API (each of the two api replicas sharing the API host;
# default half the host's cores, at least 1 — two runtimes using every core
# oversubscribed the node and missed the query-embedding p95),
# LOAD_EMBED_THREADS_ALL (`--role all`, alone on the API host; default 0),
# LOAD_PG_ARGS (extra `postgres -c`).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT=${OUT:-${TMPDIR:-/tmp}/multihost-load}
DURATION=${DURATION:-30s}
MIXED_DURATION=${MIXED_DURATION:-60s}
RATE=${RATE:-20}
WRITE_RATE=${WRITE_RATE:-20}
SIZES=${SIZES:-1000,10000,100000}
: "${LOAD_SSH_PG:?}" "${LOAD_ADDR_PG:?}" "${LOAD_SSH_API:?}" "${LOAD_ADDR_API:?}"
: "${LOAD_SSH_EMBED:?}" "${LOAD_SSH_K6:?}"
DOCKER=${LOAD_DOCKER:-sudo docker}
SUDO=${LOAD_SUDO:-sudo}
PG_PORT=${LOAD_PG_PORT:-55440}
LB_PORT=${LOAD_LB_PORT:-18080}
ALL_PORT=${LOAD_ALL_PORT:-17433}
TAG=sentinal-knowledge:mhload
RD=sentinal-mhload # remote work dir, relative to the remote home
PULLED=(pgvector/pgvector:pg17 oven/bun:1.3.10 caddy:2.10-alpine grafana/k6:2.4.0)
CPU_PG=${LOAD_CPUS_PG:+--cpuset-cpus=$LOAD_CPUS_PG}
CPU_K6=${LOAD_CPUS_K6:+--cpuset-cpus=$LOAD_CPUS_K6}
EMBED_THREADS=${LOAD_EMBED_THREADS:-0}
EMBED_THREADS_ALL=${LOAD_EMBED_THREADS_ALL:-0}
rand() { (LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1") 2>/dev/null || true; }
say() { echo "[mhload] $*"; }
r() {
  local h=$1
  shift
  ssh -o BatchMode=yes -o LogLevel=ERROR "$h" "$@"
}
HOSTS=$(printf '%s\n' "$LOAD_SSH_PG" "$LOAD_SSH_API" "$LOAD_SSH_EMBED" "$LOAD_SSH_K6" | sort -u)

mkdir -p "$OUT/out"
rm -f "$OUT"/out/*.json "$OUT"/out/*.metrics "$OUT"/out/*.log

# Images present before the run are kept on cleanup.
declare -A HAD
for h in $HOSTS; do
  HAD[$h]=$(r "$h" "$DOCKER images --format '{{.Repository}}:{{.Tag}}'" | tr '\n' ' ')
done

cleanup() {
  local rc=$? h img
  [ "$rc" -ne 0 ] && for h in $HOSTS; do
    r "$h" "for c in \$($DOCKER ps -a --filter name=mhload- --format '{{.Names}}'); do
      echo \"--- \$c\"; $DOCKER logs --tail 30 \$c 2>&1; done" >&2 || true
  done
  for h in $HOSTS; do
    r "$h" "ids=\$($DOCKER ps -aq --filter name=mhload-); [ -z \"\$ids\" ] || $DOCKER rm -f -v \$ids >/dev/null
      $DOCKER network rm mhload >/dev/null 2>&1; $SUDO rm -rf ~/$RD" || true
    for img in "$TAG" "${PULLED[@]}"; do
      case " ${HAD[$h]} " in *" $img "*) ;; *) r "$h" "$DOCKER rmi $img >/dev/null 2>&1" || true ;; esac
    done
  done
  exit "$rc"
}
trap cleanup EXIT

# --- 0. sources, image -------------------------------------------------------
for h in $HOSTS; do r "$h" "rm -rf ~/$RD && mkdir -p ~/$RD/out/out && chmod 0777 ~/$RD/out/out"; done
git -C "$ROOT" archive "${LOAD_REF:-HEAD}" | r "$LOAD_SSH_PG" "mkdir -p ~/$RD/src && tar -x -C ~/$RD/src"
say "building $TAG on the PG host"
r "$LOAD_SSH_PG" "cd ~/$RD/src && $DOCKER build -q -f deploy/docker/Dockerfile \
  --build-arg VERSION=0.0.0-mhload -t $TAG . >/dev/null"
for h in $(printf '%s\n' "$LOAD_SSH_API" "$LOAD_SSH_EMBED" | sort -u); do
  [ "$h" = "$LOAD_SSH_PG" ] && continue
  say "copying the image to $h"
  r "$LOAD_SSH_PG" "$DOCKER save $TAG" | r "$h" "$DOCKER load -q >/dev/null"
done
git -C "$ROOT" archive "${LOAD_REF:-HEAD}" tests/load deploy/compose/caddy |
  r "$LOAD_SSH_K6" "mkdir -p ~/$RD/scripts && tar -x -C ~/$RD/scripts"
[ "$LOAD_SSH_API" = "$LOAD_SSH_K6" ] ||
  git -C "$ROOT" archive "${LOAD_REF:-HEAD}" deploy/compose/caddy |
  r "$LOAD_SSH_API" "mkdir -p ~/$RD/scripts && tar -x -C ~/$RD/scripts"

# --- 1. Postgres + seed --------------------------------------------------------
PG_PASSWORD=$(rand 24)
printf 'POSTGRES_PASSWORD=%s\n' "$PG_PASSWORD" | r "$LOAD_SSH_PG" "umask 077; cat > ~/$RD/pg.env"
# shellcheck disable=SC2086 # CPU_PG / LOAD_PG_ARGS are word lists
r "$LOAD_SSH_PG" "$DOCKER run -d --name mhload-postgres $CPU_PG --env-file ~/$RD/pg.env \
  -p $LOAD_ADDR_PG:$PG_PORT:5432 -p 127.0.0.1:$PG_PORT:5432 pgvector/pgvector:pg17 \
  ${LOAD_PG_ARGS:-} >/dev/null"
r "$LOAD_SSH_PG" "for i in \$(seq 1 60); do $DOCKER exec mhload-postgres pg_isready -U postgres -q && exit 0; sleep 1; done; exit 1"
sleep 2
say "postgres up on $LOAD_ADDR_PG:$PG_PORT"
# bun as the remote user (HOME=/tmp: bun's cache), so nothing is root-owned.
bunrun() {
  r "$LOAD_SSH_PG" "$DOCKER run --rm --network host --user \$(id -u):\$(id -g) -e HOME=/tmp \
    -v ~/$RD/src:/repo -v ~/$RD/out:/out -w /repo $1 oven/bun:1.3.10 $2"
}
bunrun "" "sh -c 'bun install --frozen-lockfile >/dev/null 2>&1 && bun tests/load/seed.ts \
  --admin-url postgres://postgres:$PG_PASSWORD@127.0.0.1:$PG_PORT/postgres --out /out --sizes $SIZES'"
r "$LOAD_SSH_PG" "cat ~/$RD/out/seed.json" >"$OUT/seed.json"
seed() { bun -e "console.log(require('$OUT/seed.json').$1)"; }
TOKEN=$(seed token)
OWNER_URL=$(seed ownerUrl)
APP_URL=$(bun -e "const u = new URL(require('$OUT/seed.json').appUrl);
  u.hostname = '$LOAD_ADDR_PG'; u.port = '$PG_PORT'; console.log(u.toString());")
MIXED_PID=$(bun -e "console.log(require('$OUT/seed.json').projects['10000'])")
# seed.json for k6, sha256-only tokens for the servers (uid 10001 reads them).
for h in $HOSTS; do
  [ "$h" = "$LOAD_SSH_PG" ] && continue
  r "$LOAD_SSH_PG" "tar -C ~/$RD/out -c seed.json tokens.json" | r "$h" "tar -x -C ~/$RD/out"
done
for h in $HOSTS; do
  r "$h" "cp ~/$RD/out/tokens.json ~/$RD/out/server-tokens.json && chmod 0644 ~/$RD/out/server-tokens.json
    chmod 0755 ~/$RD/out
    umask 077; printf '%s\n' \
      SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL=$APP_URL \
      SENTINAL_KNOWLEDGE_SERVER_APP_ROLE=sentinal_load_app \
      SENTINAL_KNOWLEDGE_SERVER_AUTH=tokens \
      SENTINAL_KNOWLEDGE_SERVER_RATE_PER_MIN=0 \
      SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE=/load/server-tokens.json \
      SENTINAL_KNOWLEDGE_SERVER_METRICS=loopback \
      SENTINAL_KNOWLEDGE_SERVER_DB_MAX=10 \
      SENTINAL_KNOWLEDGE_SERVER_DRAIN_MS=10000 \
      SENTINAL_KNOWLEDGE_SERVER_WRITE_TIMEOUT_MS=30000 \
      SENTINAL_KNOWLEDGE_SERVER_EMBED_THREADS=$EMBED_THREADS \
      SENTINAL_KNOWLEDGE_SERVER_EMBED_POLL_MS=100 > ~/$RD/server.env"
done

sql() {
  printf 'OWNER_URL=%s\n' "$OWNER_URL" | r "$LOAD_SSH_PG" "umask 077; cat > ~/$RD/owner.env"
  bunrun "--env-file \$HOME/$RD/owner.env" "bun -e \"
    const { SQL } = require('bun');
    const sql = new SQL({ url: process.env.OWNER_URL, max: 1 });
    $1
    await sql.close();\""
}
MIXED_MAX=$(sql "const [r] = await sql\\\`SELECT coalesce(max(id), 0)::text AS m
  FROM observations WHERE project_id = \\\${'$MIXED_PID'}\\\`; console.log(r.m);")
reset_mixed() {
  sql "const r = await sql\\\`DELETE FROM observations WHERE project_id = \\\${'$MIXED_PID'}
    AND id > \\\${Number('$MIXED_MAX')} RETURNING 1\\\`; console.log('reset_mixed: removed', r.length, 'rows');"
}

# server <host> <name> <role> [docker args...] — started detached, then healthy.
server() {
  local h=$1 name=$2 role=$3
  shift 3
  r "$h" "$DOCKER run -d --name $name --read-only --tmpfs /tmp --user 10001:10001 \
    --env-file ~/$RD/server.env -v ~/$RD/out:/load:ro $* $TAG serve --role $role >/dev/null"
}
healthy() {
  local h=$1 c
  shift
  for c in "$@"; do
    r "$h" "for i in \$(seq 1 90); do
      [ \"\$($DOCKER inspect -f '{{.State.Health.Status}}' $c)\" = healthy ] && exit 0; sleep 2; done
      echo '$c never became healthy' >&2; exit 1"
  done
}
# scrape <label> <phase> <role> <host> <container>... — /metrics from inside.
scrape() {
  local label=$1 phase=$2 role=$3 h=$4 c
  shift 4
  : >"$OUT/out/$label.$role.$phase.metrics"
  for c in "$@"; do
    r "$h" "$DOCKER exec $c curl -fsS http://127.0.0.1:7433/metrics" >>"$OUT/out/$label.$role.$phase.metrics"
  done
}
# k6run <label> <script> <base-url> [ENV=value...]
k6run() {
  local label=$1 script=$2 base=$3 kv envs=""
  shift 3
  for kv in "$@"; do envs+=" -e $kv"; done
  # shellcheck disable=SC2086
  # As the remote user: seed.json holds credentials and stays 0600.
  r "$LOAD_SSH_K6" "$DOCKER run --rm --name mhload-k6 --user \$(id -u):\$(id -g) $CPU_K6 -v ~/$RD/out:/load \
    -v ~/$RD/scripts/tests/load:/scripts:ro -e BASE_URL=$base -e TOKEN=$TOKEN \
    -e SEED=/load/seed.json -e SUMMARY=/load/out/$label.json -e DURATION=$DURATION \
    -e RATE=$RATE $envs grafana/k6:2.4.0 run --quiet /scripts/$script" \
    >"$OUT/out/$label.k6.log" 2>&1 || true
  r "$LOAD_SSH_K6" "cat ~/$RD/out/out/$label.json" >"$OUT/out/$label.json" || true
  say "$label done"
}
API=(mhload-api-1 mhload-api-2)
# Per container: `-e` overrides server.env, which every container on a host shares.
API_CORES=$(r "$LOAD_SSH_API" nproc)
EMBED_THREADS_API=${LOAD_EMBED_THREADS_API:-$((API_CORES / 2 > 0 ? API_CORES / 2 : 1))}
THREADS_ENV=SENTINAL_KNOWLEDGE_SERVER_EMBED_THREADS

reset_mixed

# --- 2. split: 2 x api behind Caddy (API host) + embed (EMBED host) ----------
r "$LOAD_SSH_API" "$DOCKER network create mhload >/dev/null"
for c in "${API[@]}"; do
  server "$LOAD_SSH_API" "$c" api --network mhload --network-alias api -e "$THREADS_ENV=$EMBED_THREADS_API"
done
server "$LOAD_SSH_EMBED" mhload-embed embed
healthy "$LOAD_SSH_API" "${API[@]}"
healthy "$LOAD_SSH_EMBED" mhload-embed
r "$LOAD_SSH_API" "$DOCKER run -d --name mhload-lb --network mhload -e KNOWLEDGE_SITE_ADDRESS=:8080 \
  -v ~/$RD/scripts/deploy/compose/caddy/Caddyfile:/etc/caddy/Caddyfile:ro \
  -p $LOAD_ADDR_API:$LB_PORT:8080 caddy:2.10-alpine >/dev/null"
sleep 6 # Caddy's dynamic upstream refresh (5 s)
say "split stack up"
LB=http://$LOAD_ADDR_API:$LB_PORT
scrape search before api "$LOAD_SSH_API" "${API[@]}"
k6run search search.js "$LB" SIZES="$SIZES"
scrape search after api "$LOAD_SSH_API" "${API[@]}"
scrape session before api "$LOAD_SSH_API" "${API[@]}"
k6run session session-start.js "$LB" SIZE=10000
scrape session after api "$LOAD_SSH_API" "${API[@]}"
scrape mixed-split before api "$LOAD_SSH_API" "${API[@]}"
scrape mixed-split before embed "$LOAD_SSH_EMBED" mhload-embed
k6run mixed-split mixed.js "$LB" SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10 # let the embed backlog drain into the lag histogram
scrape mixed-split after api "$LOAD_SSH_API" "${API[@]}"
scrape mixed-split after embed "$LOAD_SSH_EMBED" mhload-embed
r "$LOAD_SSH_API" "$DOCKER rm -f mhload-lb ${API[*]} >/dev/null"
r "$LOAD_SSH_EMBED" "$DOCKER rm -f mhload-embed >/dev/null"

# --- 3. combined: --role all, alone on the API host ----------------------------
reset_mixed
server "$LOAD_SSH_API" mhload-all all -p "$LOAD_ADDR_API:$ALL_PORT:7433" -e "$THREADS_ENV=$EMBED_THREADS_ALL"
healthy "$LOAD_SSH_API" mhload-all
say "combined server up"
scrape mixed-all before all "$LOAD_SSH_API" mhload-all
k6run mixed-all mixed.js "http://$LOAD_ADDR_API:$ALL_PORT" SIZE=10000 DURATION="$MIXED_DURATION" WRITE_RATE="$WRITE_RATE"
sleep 10
scrape mixed-all after all "$LOAD_SSH_API" mhload-all
r "$LOAD_SSH_API" "$DOCKER rm -f mhload-all >/dev/null"
reset_mixed

# --- 4. report ---------------------------------------------------------------
cpus() { r "$1" nproc; }
{
  echo "Topology: one machine per tier, plain docker over SSH (run-multihost.sh)."
  echo "postgres: $(cpus "$LOAD_SSH_PG") CPUs${LOAD_CPUS_PG:+ (cpuset $LOAD_CPUS_PG)}; api x2 + Caddy, then"
  echo "all: $API_CORES CPUs (EMBED_THREADS: api $EMBED_THREADS_API each, all $EMBED_THREADS_ALL);"
  echo "embed: $(cpus "$LOAD_SSH_EMBED") CPUs (EMBED_THREADS=$EMBED_THREADS); EMBED_THREADS 0 = every core;"
  echo "k6: $(cpus "$LOAD_SSH_K6") CPUs${LOAD_CPUS_K6:+ (cpuset $LOAD_CPUS_K6)}."
  echo
  bun "$ROOT/tests/load/report.ts" "$OUT"
} | tee "$OUT/report.md"
