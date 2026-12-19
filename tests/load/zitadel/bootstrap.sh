#!/usr/bin/env bash
# Phase 4 Task 14: a throwaway Zitadel (+ Postgres) to check what RFC 7662
# introspection of a personal access token (PAT) returns.
#
#   tests/load/zitadel/bootstrap.sh up      # start, provision, write $OUT/zitadel.env
#   tests/load/zitadel/bootstrap.sh down    # remove both containers and the network
#
# Provisioning (management API, authenticated with the FirstInstance PAT):
# project `knowledge` with roles knowledge:read|write|admin, the machine user
# granted knowledge:write, an action adding the `knowledge_tenant` claim, and
# an API app (basic auth) for introspection.
# Everything is written to $OUT (default: a temp dir), never to the repo.
set -euo pipefail

NAME=${ZITADEL_NAME:-sentinal-p4-zitadel}
NET=$NAME-net
PORT=${ZITADEL_PORT:-58080}
IMAGE=${ZITADEL_IMAGE:-ghcr.io/zitadel/zitadel:latest}
OUT=${OUT:-${TMPDIR:-/tmp}/sentinal-zitadel}
BASE="http://localhost:$PORT"

down() {
  docker rm -f "$NAME" "$NAME-db" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

api() { # method path [json]
  curl -fsS -X "$1" "$BASE$2" -H "Authorization: Bearer $PAT" \
    -H "Content-Type: application/json" ${3:+--data "$3"}
}

up() {
  mkdir -p "$OUT/bootstrap"
  chmod 777 "$OUT/bootstrap"
  docker network create "$NET" >/dev/null 2>&1 || true
  docker run -d --name "$NAME-db" --network "$NET" \
    -e POSTGRES_PASSWORD=zitadel-p4 postgres:17 >/dev/null
  until docker exec "$NAME-db" pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
  local key
  key=$(openssl rand -hex 16) # 32 chars; tr|head dies of SIGPIPE under pipefail
  docker run -d --name "$NAME" --network "$NET" -p "127.0.0.1:$PORT:8080" \
    -v "$OUT/bootstrap:/bootstrap" \
    -e ZITADEL_EXTERNALDOMAIN=localhost -e ZITADEL_EXTERNALPORT="$PORT" \
    -e ZITADEL_EXTERNALSECURE=false -e ZITADEL_TLS_ENABLED=false \
    -e ZITADEL_DATABASE_POSTGRES_HOST="$NAME-db" \
    -e ZITADEL_DATABASE_POSTGRES_PORT=5432 \
    -e ZITADEL_DATABASE_POSTGRES_DATABASE=zitadel \
    -e ZITADEL_DATABASE_POSTGRES_USER_USERNAME=zitadel \
    -e ZITADEL_DATABASE_POSTGRES_USER_PASSWORD=zitadel-p4 \
    -e ZITADEL_DATABASE_POSTGRES_USER_SSL_MODE=disable \
    -e ZITADEL_DATABASE_POSTGRES_ADMIN_USERNAME=postgres \
    -e ZITADEL_DATABASE_POSTGRES_ADMIN_PASSWORD=zitadel-p4 \
    -e ZITADEL_DATABASE_POSTGRES_ADMIN_SSL_MODE=disable \
    -e ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_USERNAME=knowledge-bot \
    -e ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_NAME=knowledge-bot \
    -e ZITADEL_FIRSTINSTANCE_ORG_MACHINE_PAT_EXPIRATIONDATE=2030-01-01T00:00:00Z \
    -e ZITADEL_FIRSTINSTANCE_PATPATH=/bootstrap/pat.txt \
    "$IMAGE" start-from-init --masterkey "$key" --tlsMode disabled >/dev/null
  for _ in $(seq 1 120); do
    [ -s "$OUT/bootstrap/pat.txt" ] && curl -fsS "$BASE/debug/ready" >/dev/null 2>&1 && break
    sleep 2
  done
  PAT=$(cat "$OUT/bootstrap/pat.txt")

  local org project user app
  org=$(api GET /auth/v1/users/me | sed -E 's/.*"resourceOwner":"([^"]+)".*/\1/')
  user=$(api GET /auth/v1/users/me | sed -E 's/.*"user":\{"id":"([^"]+)".*/\1/')
  project=$(api POST /management/v1/projects '{"name":"knowledge","projectRoleAssertion":true}' |
    sed -E 's/.*"id":"([^"]+)".*/\1/')
  for r in read write admin; do
    api POST "/management/v1/projects/$project/roles" \
      "{\"roleKey\":\"knowledge:$r\",\"displayName\":\"knowledge $r\"}" >/dev/null
  done
  api POST "/management/v1/users/$user/grants" \
    "{\"projectId\":\"$project\",\"roleKeys\":[\"knowledge:write\"]}" >/dev/null
  # PAT introspection carries no urn:zitadel:iam:user:resourceowner:id
  # (measured on 2026-12-18), and reserved urn:zitadel:iam claims cannot be
  # set by an action: the customise-token flow (2) adds `knowledge_tenant` on
  # pre-userinfo (4, also used by introspection) and pre-access-token (5).
  # The server then runs with OIDC_TENANT_CLAIM=knowledge_tenant.
  local script action
  script='function knowledgeTenant(ctx, api) { var u = ctx.v1.getUser(); if (u) api.v1.claims.setClaim(\"knowledge_tenant\", u.resourceOwner); }'
  action=$(api POST /management/v1/actions \
    "{\"name\":\"knowledgeTenant\",\"script\":\"$script\",\"timeout\":\"10s\",\"allowedToFail\":false}" |
    sed -E 's/.*"id":"([^"]+)".*/\1/')
  for trigger in 4 5; do
    api POST "/management/v1/flows/2/trigger/$trigger" "{\"actionIds\":[\"$action\"]}" >/dev/null
  done
  app=$(api POST "/management/v1/projects/$project/apps/api" \
    '{"name":"knowledge-api","authMethodType":"API_AUTH_METHOD_TYPE_BASIC"}')
  umask 077
  cat >"$OUT/zitadel.env" <<EOF
ZITADEL_ISSUER=$BASE
ZITADEL_ORG_ID=$org
ZITADEL_USER_ID=$user
ZITADEL_PROJECT_ID=$project
ZITADEL_CLIENT_ID=$(echo "$app" | sed -E 's/.*"clientId":"([^"]+)".*/\1/')
ZITADEL_CLIENT_SECRET=$(echo "$app" | sed -E 's/.*"clientSecret":"([^"]+)".*/\1/')
ZITADEL_PAT=$PAT
EOF
  echo "$OUT/zitadel.env"
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  *) echo "usage: $0 up|down" >&2; exit 2 ;;
esac
